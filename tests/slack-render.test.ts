import { describe, expect, it } from "vitest";
import { escapeMrkdwn } from "@/lib/channels/slack/escape";
import { renderApprovalCard } from "@/lib/channels/slack/render";
import { ApprovalCardSchema, type ApprovalCard } from "@/lib/channels/types";

const card: ApprovalCard = {
  tokenId: "tok_abcdefghijklmnop",
  title: "Allow posting to #support",
  lane: "owner",
  facts: [
    { label: "Slack channels", before: "#ops", after: "#ops, #support" },
    { label: "Daily spend (USD)", after: "5" },
  ],
  irreversible: ["Messages already sent to #support stay there"],
  agentNote: "Customers keep asking for order updates.",
  actions: ["allow", "reject", "later"],
};

describe("renderApprovalCard", () => {
  it("is deterministic", () => {
    expect(renderApprovalCard(card)).toEqual(renderApprovalCard(structuredClone(card)));
  });

  it("matches the snapshot", () => {
    expect(renderApprovalCard(card)).toMatchSnapshot();
  });

  it("matches the snapshot without a note or irreversible items", () => {
    expect(renderApprovalCard({ ...card, agentNote: undefined, irreversible: [], actions: ["allow", "reject"] })).toMatchSnapshot();
  });

  it("labels model text as unverified", () => {
    const text = JSON.stringify(renderApprovalCard(card));
    expect(text).toContain("Agent's note (unverified)");
  });

  it("buttons carry only the token id", () => {
    const actions = renderApprovalCard(card).find((b) => b.type === "actions") as { elements: { value: string; action_id: string }[] };
    expect(actions.elements.map((e) => e.value)).toEqual([card.tokenId, card.tokenId, card.tokenId]);
    expect(actions.elements.map((e) => e.action_id)).toEqual(["visaaa.approval.allow", "visaaa.approval.reject", "visaaa.approval.later"]);
  });

  it("neutralizes mentions and links in model text and facts", () => {
    const evil = "<!channel> <!here> <@U123ABC> <#C123|general> <https://evil.example|click> & @everyone *bold*";
    const out = JSON.stringify(renderApprovalCard({ ...card, agentNote: evil, title: "t", facts: [{ label: "<!channel>", before: "<@U1>", after: evil }] }));
    expect(out).not.toMatch(/<!channel>|<!here>|<@U|<#C|<https/);
    expect(out).toContain("&lt;!channel&gt;");
    expect(out).not.toContain("@everyone");
  });
});

describe("escapeMrkdwn", () => {
  it("escapes the three control characters", () => {
    expect(escapeMrkdwn("a & b < c > d")).toBe("a &amp; b &lt; c &gt; d");
  });
  it("breaks bare broadcast mentions", () => {
    expect(escapeMrkdwn("@channel")).not.toContain("@channel");
  });
  it("does not double-escape through the schema", () => {
    expect(ApprovalCardSchema.safeParse(card).success).toBe(true);
  });
});
