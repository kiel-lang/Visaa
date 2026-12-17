import { afterEach, describe, expect, it, vi } from "vitest";
import { requireOwner } from "@/lib/auth";
import { createChatHandler } from "@/lib/chat/handler";

afterEach(() => vi.unstubAllEnvs());

describe("requireOwner", () => {
  it("is 401 without a session cookie", async () => {
    const r = await requireOwner({ readCookie: async () => undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.response.status).toBe(401);
  });
  it("opens with the dev flag under NODE_ENV=test only", async () => {
    const noCookie = { readCookie: async () => undefined };
    vi.stubEnv("VISAAA_DEV_OWNER", "1");
    vi.stubEnv("NODE_ENV", "test");
    expect((await requireOwner(noCookie)).ok).toBe(true);
    vi.stubEnv("NODE_ENV", "development");
    expect((await requireOwner(noCookie)).ok).toBe(false);
    vi.stubEnv("NODE_ENV", "production");
    expect((await requireOwner(noCookie)).ok).toBe(false);
  });
});

describe("chat route handler auth", () => {
  it("401s without an owner and touches nothing", async () => {
    const budget = { reserve: vi.fn(), settle: vi.fn() };
    const store = { load: vi.fn(), save: vi.fn(), clear: vi.fn() };
    const res = await createChatHandler({
      requireOwner: () => requireOwner({ readCookie: async () => undefined }),
      store,
      budget,
      interview: {} as never,
    })(new Request("https://x.test/api/chat", { method: "POST", body: "{}" }));
    expect(res.status).toBe(401);
    expect(budget.reserve).not.toHaveBeenCalled();
    expect(store.load).not.toHaveBeenCalled();
  });
});
