import { Inngest } from "inngest";

/** The Inngest client, on its own so wiring modules can send events without importing every function. */
export const inngest = new Inngest({ id: "visaaa" });
