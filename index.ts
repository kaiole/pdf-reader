import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { prunePdfCache } from "./src/cache";
import { registerPdfTools } from "./src/tools";

export default function (pi: ExtensionAPI) {
	registerPdfTools(pi);
	pi.on("session_start", () => {
		// Best effort: never make session startup wait for disk maintenance.
		void prunePdfCache({ automatic: true }).catch(() => undefined);
	});
}
