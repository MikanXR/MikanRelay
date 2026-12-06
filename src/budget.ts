// The relay's daily TURN mint budget: one object every lobby asks before it
// mints, holding how many mints the current UTC day has seen. It is asked
// once for each mint and holds nothing else.

import { DurableObject } from "cloudflare:workers";

import { dailyMintBudget } from "./turn";

// The name of the one object of this class.
export const MINT_BUDGET_NAME = "relay";

const DAY_PREFIX = "day:";

export function utcDay(): string {
	return new Date().toISOString().slice(0, 10);
}

export class MintBudget extends DurableObject<Env> {
	// Takes one of today's mints. Answers the day it was taken from, or
	// undefined where the day's budget is spent. The counts of other days are
	// deleted on the way.
	async reserve(): Promise<string | undefined> {
		const day = utcDay();
		const stored = await this.ctx.storage.list<number>({ prefix: DAY_PREFIX });
		const count = stored.get(DAY_PREFIX + day) ?? 0;

		for (const key of stored.keys()) {
			if (key !== DAY_PREFIX + day) {
				this.ctx.storage.delete(key);
			}
		}

		if (count >= dailyMintBudget(this.env.TURN_DAILY_MINT_BUDGET)) {
			return undefined;
		}

		this.ctx.storage.put(DAY_PREFIX + day, count + 1);

		return day;
	}

	// Gives back a mint taken from the day, for one that failed.
	async release(day: string): Promise<void> {
		const count = await this.ctx.storage.get<number>(DAY_PREFIX + day);

		if (count !== undefined && count > 0) {
			this.ctx.storage.put(DAY_PREFIX + day, count - 1);
		}
	}
}
