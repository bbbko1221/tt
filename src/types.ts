export type TradeSide = "buy" | "sell";
export type SignalStatus = "pending_approval" | "approved" | "processing" | "executed" | "failed";

export interface Creator {
	// Solana public key of the creator / trader wallet
	pubkey: string;
	name?: string;
	source?: string;
	// number of followers / tracked traders for this creator
	followers: number;
	// tracked volume in USD
	volumeUsd: number;
	active: boolean;
}

export interface TrackedCreator extends Creator {
	// pump.fun mints this creator is known for / trading
	mints: string[];
}

export interface TradeSignal {
	signature: string;
	creatorPubkey: string;
	mint: string;
	side: TradeSide;
	tokenAmount: string;
	solAmount: string; // lamports
	timestamp: number;
	status: SignalStatus;
	// Creator's post-trade spot price (lamports per token) from TradeEvent reserves
	spotPrice?: string;
}

export interface Copier {
	pubkey: string;
	allocationSol: number;
	active: boolean;
	creators: string[];
	createdAt: number;
	// phone number (E.164) used for whatsapp alerts, optional
	phone?: string;
	// flagged as a "big wallet" (main copier / whale) - triggers cascade exits
	big?: boolean;
}

export interface WhatsAppCommandAction {
	type:
		| "follow"
		| "unfollow"
		| "start"
		| "stop"
		| "signals"
		| "copiers"
		| "help";
	pubkey?: string;
	allocationSol?: number;
}

export interface WhatsAppCommandResult {
	reply: string;
	actions?: WhatsAppCommandAction[];
}
