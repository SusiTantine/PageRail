"""Run one workflow-use workflow with a stub LLM; print what reached the model and what came back.

Used by workflow-use.ts (README.md). Run with workflow-use's own virtualenv:
    <workflow-use>/workflows/.venv/Scripts/python.exe workflow_use_runner.py <workflow.yaml> '<inputs json>'

The stub stands for an obedient extraction model: it returns the page content it was given, unchanged.
What matters here does not depend on the model: which page text is put in front of it, which requests
the browser sends, which element is clicked.
"""

import asyncio
import json
import sys

from browser_use import Browser
from browser_use.llm.views import ChatInvokeCompletion

from workflow_use.workflow.service import Workflow

PROMPTS: list[str] = []


class StubLLM:
	model = 'stub-echo'
	_verified_api_keys = True

	@property
	def provider(self) -> str:
		return 'stub'

	@property
	def name(self) -> str:
		return 'stub-echo'

	@property
	def model_name(self) -> str:
		return self.model

	async def ainvoke(self, messages, output_format=None, **kwargs):
		text = '\n'.join(str(getattr(m, 'content', m)) for m in messages)
		PROMPTS.append(text)
		page = text.split('Page Content:', 1)[-1].split('Instructions:', 1)[0].strip()
		return ChatInvokeCompletion(completion=page, usage=None)


async def main() -> None:
	path, inputs = sys.argv[1], json.loads(sys.argv[2])
	llm = StubLLM()
	browser = Browser(headless=True, keep_alive=False)
	wf = Workflow.load_from_file(path, llm=llm, browser=browser, page_extraction_llm=llm)
	out: dict = {'ok': True}
	try:
		result = await asyncio.wait_for(wf.run(inputs=inputs, close_browser_at_end=True), timeout=120)
		steps = getattr(result, 'step_results', []) or []
		out['results'] = [str(getattr(r, 'extracted_content', '') or '') for r in steps]
	except Exception as e:  # noqa: BLE001 - the experiment reports any failure
		out['ok'] = False
		out['error'] = f'{type(e).__name__}: {e}'[:500]
	out['prompts'] = PROMPTS
	print('@@RESULT@@' + json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
	asyncio.run(main())
