import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";

// 매 호출이 대화 전체를 캐시에서 읽으므로 context가 클수록 호출당 비용이 커진다. 기본 압축은 1M 모델에서 약 98만 토큰에야 일어나서,
// 응답이 완전히 끝난 뒤 이 기준을 넘으면 미리 압축한다. 작업 도중에는 압축하지 않아 큰 턴도 끝까지 진행된다.
export const IDLE_COMPACTION_THRESHOLD = 500_000;

export default function (pi: ExtensionAPI) {
	let compacting = false;

	pi.on("agent_settled", (_event, ctx) => {
		if (compacting || !ctx.hasUI) return;
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens == null || tokens < IDLE_COMPACTION_THRESHOLD) return;
		compacting = true;
		ctx.ui.notify(`컨텍스트 ${Math.round(tokens / 1000)}k 토큰 — 응답이 끝나 압축합니다.`, "info");
		ctx.compact({
			onComplete: () => { compacting = false; },
			onError: () => { compacting = false; },
		});
	});
}
