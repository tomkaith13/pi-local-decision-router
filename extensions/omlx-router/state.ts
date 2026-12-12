import type { RouterConfig } from "./config.ts";

/** Runtime switches for `/omlx-router`, saved to the session so they survive a restart. */
export const STATE_ENTRY = "omlx-router";

export interface RuntimeState {
	/** Overrides `classifier.enabled` from the config file. Undefined = use the config. */
	classifier?: boolean;
	/** Model selected before `/omlx-router on`, restored by `/omlx-router off`. */
	previous?: { provider: string; id: string };
}

export const runtime: RuntimeState = {};

export function classifierOn(config: RouterConfig): boolean {
	return runtime.classifier ?? config.classifierEnabled;
}
