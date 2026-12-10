"""Tests for the phase-2 agent flow: executor → evaluator → retry/finalize."""

import json
import unittest
from unittest.mock import MagicMock, patch

from google.genai import types as gt

from agent.autonomous_loop import execute_autonomous_loop
from agent.lc import evaluator, flow, runner
from agent.lc.evaluator import Verdict
from agent.lc.graph_executor import ToolStep
from agent.stop_check import StopRequestedError


REQUEST = "what is the weather?"
# Every executor round calls a tool unless a test says otherwise: the
# evaluator only checks rounds that used tools.
_STEP = [(ToolStep("get_weather", {"city": "Rio"}, "1"), "Sunny, 25°C")]


def _verdict(status, **kw):
    return json.dumps({"status": status, **kw})


class _FlowCase(unittest.TestCase):
    """Runs execute_autonomous_loop with AGENT_FLOW=graph and scripted models."""

    def setUp(self):
        self.answers = []
        self.verdicts = []
        self.exec_calls = []
        self.eval_inputs = []
        self.feedback = []
        self.tool_steps = {}  # executor round -> steps reported by the runner
        self.planner_mode = "off"
        self.plan_inputs = []
        self.plans = []

        from agent.llm_usage import _usage_stage
        self.stages = []

        def fake_invoke(history, config_kwargs, content, models, *a, **k):
            self.stages.append(_usage_stage.get())
            self.exec_calls.append(list(content))
            steps = self.tool_steps.get(len(self.exec_calls), _STEP)
            sink = runner._tool_steps_sink.get()
            if steps and sink is not None:
                sink.extend(steps)
            return self.answers.pop(0)

        def fake_route(model_name, history, cfg, content, *a, summarize=False, **k):
            assert summarize, "planner/evaluator must use the plain-text backend"
            self.stages.append(_usage_stage.get())
            if "plan the work" in cfg["system_instruction"]:
                self.plan_inputs.append((model_name, cfg["system_instruction"], content))
                return self.plans.pop(0)
            self.eval_inputs.append((model_name, cfg["system_instruction"], content))
            item = self.verdicts.pop(0)
            if isinstance(item, Exception):
                raise item
            return item

        patches = [
            patch("agent.lc.settings.graph_flow_enabled", return_value=True),
            patch("agent.lc.settings.evaluator_model", return_value=""),
            patch("agent.lc.settings.planner_mode", side_effect=lambda: self.planner_mode),
            patch("agent.lc.settings.planner_model", return_value=""),
            patch("agent.llm_router.invoke_llm_with_fallback", side_effect=fake_invoke),
            patch("agent.llm_router.route_llm_call", side_effect=fake_route),
            patch("agent.lc.flow.insert_feedback",
                  side_effect=lambda c, t, s, m, text: self.feedback.append(text)),
        ]
        for p in patches:
            p.start()
            self.addCleanup(p.stop)
        self.cursor = MagicMock()
        self.cursor.fetchone.return_value = None  # no /stop
        self.history = []

    def run_flow(self, limit, content=REQUEST, models=("m1", "m2"),
                 tools=None, show_plan=True):
        config = {"system_instruction": "sys"}
        if tools:
            config["tools"] = tools
        with patch("agent.autonomous_loop.get_config", return_value=str(limit)):
            return execute_autonomous_loop(
                self.history, config, [content], list(models),
                self.cursor, "sid", "mid", is_ide=False, show_plan_in_chat=show_plan,
            )


class TestAgentFlow(_FlowCase):
    def test_limit_one_skips_the_evaluator(self):
        self.answers = ["sunny"]
        self.assertEqual(self.run_flow(1), "sunny")
        self.assertEqual(self.eval_inputs, [])

    def test_done_ends_after_one_round(self):
        self.answers = ["sunny"]
        self.verdicts = [_verdict("done", reason="answered")]
        self.assertEqual(self.run_flow(3), "sunny")
        self.assertEqual(len(self.exec_calls), 1)
        model, prompt, eval_input = self.eval_inputs[0]
        self.assertEqual(model, "m1")
        self.assertIn("needs_more_work", prompt)
        self.assertIn("what is the weather?", eval_input)
        self.assertIn("sunny", eval_input)

    def test_needs_more_work_retries_with_the_reviewer_instruction(self):
        self.answers = ["I will check.", "Sunny, 25°C."]
        self.verdicts = [
            _verdict("needs_more_work", reason="no forecast given",
                     missing=["temperature"], next_instruction="call the weather tool"),
            _verdict("done"),
        ]
        self.assertEqual(self.run_flow(3), "Sunny, 25°C.")
        retry_text = self.exec_calls[1][0].text
        self.assertIn("no forecast given", retry_text)
        self.assertIn("- temperature", retry_text)
        self.assertIn("call the weather tool", retry_text)
        # The first round moved into the history (user turn + model answer).
        self.assertEqual([c.role for c in self.history], ["user", "model"])
        self.assertEqual(self.history[1].parts[0].text, "I will check.")
        self.assertIn("🔄 Agent reflecting (Iteration 1/3)...", self.feedback)
        self.assertFalse(any("no forecast" in f for f in self.feedback))

    def test_retry_keeps_the_turn_attachment(self):
        """A second round still sees the video the user asked about."""
        from google.genai import types

        video = types.Part.from_bytes(data=b"fake mp4", mime_type="video/mp4")
        self.answers = ["Lies: ...", "Lies, in detail: ..."]
        self.verdicts = [_verdict("needs_more_work", reason="more detail"), _verdict("done")]
        with patch("agent.autonomous_loop.get_config", return_value="3"):
            execute_autonomous_loop(
                self.history, {"system_instruction": "sys"}, [video, REQUEST], ["m1"],
                self.cursor, "sid", "mid", is_ide=False,
            )
        kept = [p for p in self.history[0].parts if getattr(p, "inline_data", None)]
        self.assertEqual(kept[0].inline_data.mime_type, "video/mp4")
        _, prompt, _ = self.eval_inputs[0]
        self.assertIn("never ask for more work only because you cannot see", prompt)

    def test_needs_user_input_and_failed_end_the_turn(self):
        for status in ("needs_user_input", "failed"):
            with self.subTest(status=status):
                self.exec_calls.clear()
                self.answers = ["Which city?"]
                self.verdicts = [_verdict(status)]
                self.assertEqual(self.run_flow(5), "Which city?")
                self.assertEqual(len(self.exec_calls), 1)

    def test_limit_stops_the_loop_with_the_last_answer(self):
        self.answers = ["a1", "a2", "a3"]
        self.verdicts = [_verdict("needs_more_work"), _verdict("needs_more_work")]
        self.assertEqual(self.run_flow(3), "a3")
        self.assertEqual(len(self.exec_calls), 3)
        self.assertEqual(len(self.eval_inputs), 2)  # no verdict after the last round

    def test_invalid_verdict_falls_back_to_next_model_then_keeps_answer(self):
        self.answers = ["sunny"]
        self.verdicts = [RuntimeError("down"), "not json"]
        self.assertEqual(self.run_flow(3), "sunny")
        self.assertEqual([m for m, _, _ in self.eval_inputs], ["m1", "m2"])
        self.assertEqual(len(self.exec_calls), 1)

    def test_evaluator_fails_over_fast_on_503_except_on_last_model(self):
        from agent.llm_router import route_llm_call as scripted_route
        from agent.openai_tools import _has_fallback_model

        flags = []

        def spy(*a, **k):
            flags.append(_has_fallback_model.get())
            return scripted_route(*a, **k)

        self.answers = ["sunny"]
        self.verdicts = [RuntimeError("503"), _verdict("done")]
        with patch("agent.llm_router.route_llm_call", side_effect=spy):
            self.run_flow(3)
        self.assertEqual(flags, [True, False])
        self.assertFalse(_has_fallback_model.get())

    def test_evaluator_model_setting_is_used(self):
        self.answers = ["sunny"]
        self.verdicts = [_verdict("done")]
        with patch("agent.lc.settings.evaluator_model", return_value="cheap"):
            self.run_flow(3)
        self.assertEqual(self.eval_inputs[0][0], "cheap")

    def test_tool_results_reach_the_evaluator(self):
        step = ToolStep("weather", {"city": "Rio"}, "1")
        self.tool_steps = {1: [(step, "25°C")]}
        self.answers = ["Sunny, 25°C."]
        self.verdicts = [_verdict("done")]
        self.run_flow(3)
        self.assertIn("weather({'city': 'Rio'}) -> 25°C", self.eval_inputs[0][2])

    def test_legacy_json_answer_is_unwrapped(self):
        self.answers = [json.dumps({
            "user_prompt": "q", "llm_response": "plain answer",
            "is_the_user_request_completely_satisfied": True,
        })]
        self.assertEqual(self.run_flow(1), "plain answer")

    def test_stop_between_rounds_returns_the_stop_message(self):
        self.answers = ["a1", "a2"]
        self.verdicts = [_verdict("needs_more_work")]
        polls = iter([[], [{"content": "/stop"}]])  # polled once per round
        self.cursor.fetchall.side_effect = lambda: next(polls, [{"content": "/stop"}])
        out = self.run_flow(3)
        self.assertIn("/stop", out)
        self.assertEqual(len(self.exec_calls), 1)

    def test_stop_during_the_last_call_drops_its_answer(self):
        self.answers = ["a1"]
        polls = iter([[]])  # no stop before the call, stop when it returns
        self.cursor.fetchall.side_effect = lambda: next(polls, [{"content": "/stop"}])
        self.assertIn("/stop", self.run_flow(1))

    def test_stop_inside_executor_returns_the_stop_message(self):
        with patch("agent.llm_router.invoke_llm_with_fallback", side_effect=StopRequestedError()):
            self.assertIn("/stop", self.run_flow(3))


def weather(city: str) -> str:
    """Current weather for a city."""
    return "25°C"


class TestRoundsWithoutTools(_FlowCase):
    """The evaluator only reviews rounds that used tools."""

    def test_answer_without_tools_skips_evaluator(self):
        self.tool_steps = {1: []}
        self.answers = ["A Revolução Francesa começou em 1789 e ..."]
        out = self.run_flow(3, content="me explique em detalhes as causas da Revolução Francesa, "
                                       "com contexto econômico, social e político")
        self.assertTrue(out.startswith("A Revolução"))
        self.assertEqual(self.eval_inputs, [])

    def test_retry_round_without_tools_ends_the_turn(self):
        self.tool_steps = {2: []}
        self.answers = ["Registrado!", "Não consegui anotar."]
        self.verdicts = [_verdict("needs_more_work", reason="claims a failed action")]
        self.assertEqual(self.run_flow(3), "Não consegui anotar.")
        self.assertEqual(len(self.eval_inputs), 1)

    def test_auto_planner_runs_whatever_the_length(self):
        self.planner_mode = "auto"
        self.plans = [json.dumps({"needs_plan": False, "steps": []})]
        self.answers = ["sunny"]
        self.run_flow(1, content="clima?", tools=[weather])
        self.assertEqual(len(self.plan_inputs), 1)


class TestPlanner(_FlowCase):
    PLAN = json.dumps({"needs_plan": True, "steps": ["Call weather for Rio", "Answer the user"]})

    def test_off_never_calls_the_planner(self):
        self.answers = ["sunny"]
        self.run_flow(1, tools=[weather])
        self.assertEqual(self.plan_inputs, [])

    def test_plan_goes_to_chat_executor_and_evaluator(self):
        self.planner_mode = "always"
        self.plans = [self.PLAN]
        self.answers = ["Sunny, 25°C."]
        self.verdicts = [_verdict("done")]
        self.assertEqual(self.run_flow(3, tools=[weather]), "Sunny, 25°C.")
        _, prompt, plan_input = self.plan_inputs[0]
        self.assertIn("Always write a plan", prompt)
        self.assertIn("- weather: Current weather for a city.", plan_input)
        self.assertIn("📋 Execution Plan:\n1. Call weather for Rio\n2. Answer the user", self.feedback)
        sent = self.exec_calls[0]
        self.assertEqual(sent[0], REQUEST)
        self.assertIn("1. Call weather for Rio", sent[1])
        self.assertIn("PLAN:\n1. Call weather for Rio", self.eval_inputs[0][2])

    def test_planner_knows_the_executor_sees_the_attachment(self):
        """Otherwise it planned analyze_image to read a WhatsApp photo."""
        from google.genai import types

        image = types.Part.from_bytes(data=b"fake png", mime_type="image/png")
        self.planner_mode = "always"
        self.plans = [json.dumps({"needs_plan": True, "steps": ["Answer the user"]})]
        self.answers = ["It says hi."]
        self.verdicts = [_verdict("done")]
        with patch("agent.autonomous_loop.get_config", return_value="3"):
            execute_autonomous_loop(
                self.history, {"system_instruction": "sys", "tools": [weather]},
                [image, REQUEST], ["m1"], self.cursor, "sid", "mid", is_ide=False,
            )
        _, prompt, plan_input = self.plan_inputs[0]
        self.assertIn("Never plan a tool only to view, read or describe an attachment", prompt)
        self.assertIn("ATTACHED TO THE REQUEST (the assistant sees them directly): image/png",
                      plan_input)

    def test_usage_is_tagged_per_node(self):
        self.planner_mode = "always"
        self.plans = [self.PLAN]
        self.answers = ["a1", "a2"]
        self.verdicts = [_verdict("needs_more_work"), _verdict("done")]
        self.run_flow(3, tools=[weather])
        self.assertEqual(self.stages, ["planner", "executor", "evaluator", "executor", "evaluator"])

    def test_status_reported_at_each_step(self):
        from agent import status

        seen = []
        self.planner_mode = "always"
        self.plans = [self.PLAN]
        self.answers = ["a1", "a2"]
        self.verdicts = [_verdict("needs_more_work"), _verdict("done")]
        token = status.set_status_reporter(seen.append)
        try:
            self.run_flow(3, tools=[weather])
        finally:
            status.reset_status_reporter(token)
        self.assertEqual(seen, [status.PLANNING, status.REVIEWING, status.REFINING, status.REVIEWING])

    def test_plan_is_kept_in_history_on_retry(self):
        self.planner_mode = "always"
        self.plans = [self.PLAN]
        self.answers = ["a1", "a2"]
        self.verdicts = [_verdict("needs_more_work"), _verdict("done")]
        self.run_flow(3, tools=[weather])
        user_turn = " ".join(p.text for p in self.history[0].parts)
        self.assertIn("Call weather for Rio", user_turn)
        self.assertNotIn("Call weather", self.exec_calls[1][0].text)

    def test_hidden_plan_is_not_shown(self):
        self.planner_mode = "always"
        self.plans = [self.PLAN]
        self.answers = ["sunny"]
        self.run_flow(1, tools=[weather], show_plan=False)
        self.assertFalse(any(f.startswith("📋") for f in self.feedback))
        self.assertIn("1. Call weather for Rio", self.exec_calls[0][1])

    def test_auto_skips_without_tools_and_when_not_needed(self):
        self.planner_mode = "auto"
        self.answers = ["hi!"]
        self.run_flow(1)
        self.assertEqual(self.plan_inputs, [])

        self.plans = [json.dumps({"needs_plan": False, "steps": ["x"]})]
        self.answers = ["hi!"]
        self.run_flow(1, tools=[weather])
        self.assertEqual(len(self.plan_inputs), 1)
        self.assertEqual(self.exec_calls[-1], [REQUEST])

    def test_planner_failure_runs_without_plan(self):
        self.planner_mode = "always"
        self.plans = ["nope", "still nope"]
        self.answers = ["sunny"]
        self.assertEqual(self.run_flow(1, tools=[weather]), "sunny")
        self.assertEqual(self.exec_calls[0], [REQUEST])


class TestPlannerSettings(unittest.TestCase):
    def _mode(self, **cfg):
        from agent.lc import settings

        with patch.object(settings, "_cfg", side_effect=lambda k, d=None: cfg.get(k, d)):
            return settings.planner_mode()

    def test_modes(self):
        self.assertEqual(self._mode(), "off")
        self.assertEqual(self._mode(PLAN_BEFORE_EXECUTION="true"), "always")
        self.assertEqual(self._mode(AGENT_PLANNER="Auto", PLAN_BEFORE_EXECUTION="true"), "auto")
        self.assertEqual(self._mode(AGENT_PLANNER="bogus"), "off")

    def test_prose_plan_prefix_is_skipped_in_graph_flow(self):
        from utils.message_utils import apply_plan_before_execution

        with patch("agent.lc.settings.graph_flow_enabled", return_value=True), \
                patch("database.get_config", return_value="true"):
            self.assertEqual(apply_plan_before_execution("do it"), "do it")


class TestVerdict(unittest.TestCase):
    def test_parse_variants(self):
        v = evaluator.parse_verdict('```json\n{"status": " DONE ", "missing": "x"}\n```')
        self.assertEqual((v.status, v.missing), ("done", ["x"]))
        self.assertIsNone(evaluator.parse_verdict('{"status": "maybe"}'))
        self.assertIsNone(evaluator.parse_verdict("no json"))

    def test_retry_instruction_without_details(self):
        text = flow.retry_instruction(Verdict(status="needs_more_work"))
        self.assertIn("does not fully address", text)
        self.assertNotIn("Still missing", text)


class TestNoContractInGraphFlow(unittest.TestCase):
    def test_prompt_has_no_json_contract(self):
        from agent.lc import prompts

        cursor = MagicMock()
        cursor.fetchall.return_value = []
        with patch("agent.lc.settings.graph_flow_enabled", return_value=True):
            text = prompts.build_system_prompt(cursor=cursor, worker={"worker_instructions": "Be nice"})
        self.assertIn("Be nice", text)
        self.assertNotIn("is_the_user_request_completely_satisfied", text)

    def test_router_skips_structured_output(self):
        from agent import llm_router

        conn = MagicMock()
        conn.cursor.return_value.fetchone.return_value = None
        seen = {}

        def fake_runner(model_name, history, kwargs, *a, **k):
            seen.update(kwargs)
            return "ok"

        with patch("agent.lc.settings.graph_flow_enabled", return_value=True), \
                patch("agent.lc.settings.stack_enabled", return_value=True), \
                patch("database.get_db", return_value=conn), \
                patch("agent.lc.runner.run_langchain_llm", side_effect=fake_runner):
            llm_router.route_llm_call("gpt-4o", [], {"system_instruction": "sys"}, "hi",
                                      MagicMock(), "sid", "mid", False)
        self.assertEqual(seen["system_instruction"], "sys")
        self.assertNotIn("lc_openai_response_format", seen)


if __name__ == "__main__":
    unittest.main()
