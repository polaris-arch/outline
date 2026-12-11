import {
  buildCollection,
  buildComment,
  buildDocument,
  buildResolvedComment,
  buildShare,
  buildTemplate,
  buildUser,
} from "@server/test/factories";
import { getTestServer } from "@server/test/support";
import { buildOAuthUser, callMcpTool } from "@server/test/McpHelper";

const server = getTestServer();

describe("fetch", () => {
  it("returns collection details", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "collection",
      id: collection.id,
    });

    expect(res?.result?.content).toBeDefined();
    expect(res!.result!.content!.length).toBeGreaterThanOrEqual(1);

    const data = JSON.parse(res!.result!.content![0].text ?? "{}");
    expect(data.id).toEqual(collection.id);
    expect(data.url).toMatch(/^https?:\/\//);
  });

  it("does not return the document tree of a private collection to a non-member admin", async () => {
    const { user, accessToken } = await buildOAuthUser({ role: "admin" });
    const author = await buildUser({ teamId: user.teamId });
    const collection = await buildCollection({
      teamId: author.teamId,
      userId: author.id,
      permission: null,
    });
    const document = await buildDocument({
      teamId: author.teamId,
      userId: author.id,
      collectionId: collection.id,
      title: "Secret plans",
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "collection",
      id: collection.id,
    });

    const content = res?.result?.content ?? [];
    expect(content.length).toEqual(1);
    expect(JSON.parse(content[0].text ?? "{}").id).toEqual(collection.id);
    expect(JSON.stringify(content)).not.toContain(document.id);
  });

  it("returns the document tree of a private collection to a member", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
      permission: null,
    });
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "collection",
      id: collection.id,
    });

    const content = res?.result?.content ?? [];
    expect(content.length).toEqual(2);
    expect(content[1].text).toContain(document.id);
  });

  it("returns document metadata and markdown", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
      text: "# Hello\n\nWorld",
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
    });

    expect(res?.result?.content).toBeDefined();
    expect(res!.result!.content!.length).toEqual(2);

    // First content is JSON metadata
    const metadata = JSON.parse(res!.result!.content![0].text ?? "{}");
    expect(metadata.document.id).toEqual(document.id);
    expect(metadata.document.title).toEqual(document.title);
    expect(metadata.document.url).toMatch(/^https?:\/\//);
    expect(metadata.textLength).toBeUndefined();
    expect(metadata.nextOffset).toBeUndefined();

    // Second content is markdown text
    expect(res!.result!.content![1].text).toContain("Hello");
  });

  it("reads one section and its subsections from a long document", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const target =
      "## Rollback\n\nRestore the previous build.\n\n### Verify\n\nCheck **health**.";
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      title: "Operations runbook",
      text: [
        "## Setup",
        "Review the environment before rollout. ".repeat(1500).trimEnd(),
        target,
        "## Rollback",
        "Instructions for another environment.",
      ].join("\n\n"),
    });
    const fetch = (input: Record<string, unknown>) =>
      callMcpTool(server, accessToken, "fetch", {
        resource: "document",
        id: document.id,
        ...input,
      });

    const outline = await fetch({ scope: "outline" });
    expect(outline?.result?.content).toHaveLength(1);
    const directory = JSON.parse(outline!.result!.content![0].text!);
    expect(directory.headings.map((h: { title: string }) => h.title)).toEqual([
      "Setup",
      "Rollback",
      "Verify",
      "Rollback",
    ]);
    const sectionId = directory.headings[1].sectionId;
    expect(sectionId).not.toBe(directory.headings[3].sectionId);
    const section = await fetch({ scope: "section", sectionId });
    expect(section?.result?.content?.[1].text).toBe(target);
    expect(JSON.parse(section!.result!.content![0].text!)).toMatchObject({
      sectionId,
      document: { id: document.id, revision: document.revisionCount },
    });

    const next = await fetch({ scope: "outline", limit: 2 });
    const first = JSON.parse(next!.result!.content![0].text!);
    const remaining = await fetch({
      scope: "outline",
      limit: 2,
      offset: first.nextOffset,
    });
    expect([
      ...first.headings,
      ...JSON.parse(remaining!.result!.content![0].text!).headings,
    ]).toEqual(directory.headings);

    let markdown = "";
    let offset: number | undefined = 0;
    do {
      const page = await fetch({
        scope: "section",
        sectionId,
        limit: 13,
        offset,
      });
      markdown += page!.result!.content![1].text;
      offset = JSON.parse(page!.result!.content![0].text!).nextOffset;
    } while (offset !== undefined);
    expect(markdown).toBe(target);
  });

  it("reads headings from legacy markdown and continues a section at the default page limit", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const body = "😀".repeat(16_500);
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      content: null,
      text: `## First\n\n${body}\n\n## Next`,
    });
    const params = { resource: "document", id: document.id };
    const outline = await callMcpTool(server, accessToken, "fetch", {
      ...params,
      scope: "outline",
    });
    const [{ sectionId }] = JSON.parse(
      outline!.result!.content![0].text!
    ).headings;
    const section = { ...params, scope: "section", sectionId };
    let text = "";
    let offset: number | undefined = 0;
    let pages = 0;
    do {
      const page = await callMcpTool(server, accessToken, "fetch", {
        ...section,
        offset,
      });
      const part = page!.result!.content![1].text!;
      expect(part.isWellFormed()).toBe(true);
      text += part;
      offset = JSON.parse(page!.result!.content![0].text!).nextOffset;
      pages++;
    } while (offset !== undefined);
    expect(pages).toBeGreaterThan(1);
    expect(text).toBe(`## First\n\n${body}`);
    for (const invalid of [text.indexOf("😀") + 1, text.length + 1]) {
      const res = await callMcpTool(server, accessToken, "fetch", {
        ...section,
        offset: invalid,
      });
      expect(res?.result?.isError).toBe(true);
      expect(res?.result?.content?.[0].text).toContain(
        "Invalid section offset"
      );
    }
  });

  it("recognizes a toggle heading and preserves its body", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      content: {
        type: "doc",
        content: [
          {
            type: "container_toggle",
            content: [
              {
                type: "heading",
                attrs: { level: 2 },
                content: [{ type: "text", text: "Details" }],
              },
              {
                type: "paragraph",
                content: [{ type: "text", text: "Hidden body" }],
              },
            ],
          },
          {
            type: "heading",
            attrs: { level: 2 },
            content: [{ type: "text", text: "Another section" }],
          },
        ],
      },
    });
    const params = { resource: "document", id: document.id };
    const outline = await callMcpTool(server, accessToken, "fetch", {
      ...params,
      scope: "outline",
    });
    const [heading] = JSON.parse(outline!.result!.content![0].text!).headings;
    expect(heading.title).toBe("Details");
    const section = await callMcpTool(server, accessToken, "fetch", {
      ...params,
      scope: "section",
      sectionId: heading.sectionId,
    });
    const part = section!.result!.content![1].text!;
    expect(part).toContain("Hidden body");
    expect(part).not.toContain("Another section");
  });

  it("rejects foreign and stale section references", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const fields = {
      teamId: user.teamId,
      userId: user.id,
      text: "## Start\n\nFirst steps",
    };
    const document = await buildDocument(fields);
    const other = await buildDocument(fields);
    const outline = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
      scope: "outline",
    });
    const [{ sectionId }] = JSON.parse(
      outline!.result!.content![0].text!
    ).headings;
    await callMcpTool(server, accessToken, "update_document", {
      id: document.id,
      text: "## New section",
    });

    for (const id of [other.id, document.id]) {
      const result = await callMcpTool(server, accessToken, "fetch", {
        resource: "document",
        id,
        scope: "section",
        sectionId,
      });
      expect(result?.result?.isError).toBe(true);
      expect(result?.result?.content?.[0].text).toContain(
        "Fetch its outline again"
      );
    }
  });

  it.each(["outline", "section"])(
    "requires read access for the %s scope",
    async (scope) => {
      const { user, accessToken } = await buildOAuthUser();
      const author = await buildUser({ teamId: user.teamId });
      const collection = await buildCollection({
        teamId: author.teamId,
        userId: author.id,
        permission: null,
      });
      const document = await buildDocument({
        teamId: author.teamId,
        userId: author.id,
        collectionId: collection.id,
        text: "## Private heading",
      });
      const res = await callMcpTool(server, accessToken, "fetch", {
        resource: "document",
        id: document.id,
        scope,
        ...(scope === "section" && {
          sectionId: `${document.id}:${document.revisionCount}:0`,
        }),
      });
      expect(res?.result?.isError).toBe(true);
      expect(JSON.stringify(res?.result)).not.toContain("Private heading");
    }
  );

  it("returns the public share url for a shared document", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
    });
    const share = await buildShare({
      teamId: user.teamId,
      userId: user.id,
      documentId: document.id,
      published: true,
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
    });

    const metadata = JSON.parse(res!.result!.content![0].text ?? "{}");
    expect(metadata.shareUrl).toMatch(/^https?:\/\//);
    expect(metadata.shareUrl).toContain(`/s/${share.id}`);
  });

  it("omits shareUrl when the share is revoked", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
    });
    await buildShare({
      teamId: user.teamId,
      userId: user.id,
      documentId: document.id,
      published: true,
      revokedAt: new Date(),
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
    });

    const metadata = JSON.parse(res!.result!.content![0].text ?? "{}");
    expect(metadata.shareUrl).toBeUndefined();
  });

  it("returns the public share url for a shared collection", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const share = await buildShare({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
      published: true,
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "collection",
      id: collection.id,
    });

    const data = JSON.parse(res!.result!.content![0].text ?? "{}");
    expect(data.shareUrl).toMatch(/^https?:\/\//);
    expect(data.shareUrl).toContain(`/s/${share.id}`);
  });

  it("returns unresolved commentCount on documents", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
    });
    const thread = await buildComment({
      documentId: document.id,
      userId: user.id,
    });
    await buildComment({
      documentId: document.id,
      userId: user.id,
      parentCommentId: thread.id,
    });
    await buildResolvedComment(user, {
      documentId: document.id,
      userId: user.id,
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
    });

    const metadata = JSON.parse(res!.result!.content![0].text ?? "{}");
    expect(metadata.document.commentCount).toEqual(2);
  });

  it("returns template metadata and markdown", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const template = await buildTemplate({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
      text: "Body of the template",
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "template",
      id: template.id,
    });

    expect(res?.result?.isError).not.toBe(true);
    expect(res!.result!.content!.length).toEqual(2);

    const metadata = JSON.parse(res!.result!.content![0].text ?? "{}");
    expect(metadata.id).toEqual(template.id);
    expect(metadata.url).toMatch(/^https?:\/\//);

    expect(res!.result!.content![1].text).toContain("Body of the template");
  });

  it("pages long document text on line boundaries", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const lines = Array.from({ length: 50 }, (_, i) => `Line ${i}`);
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
      text: lines.join("\n\n"),
    });

    let offset = 0;
    let combined = "";
    let pages = 0;
    let textLength = 0;

    do {
      const res = await callMcpTool(server, accessToken, "fetch", {
        resource: "document",
        id: document.id,
        offset,
        limit: 100,
      });
      const metadata = JSON.parse(res!.result!.content![0].text ?? "{}");
      const text = res!.result!.content![1].text ?? "";

      expect(text.length).toBeLessThanOrEqual(100);
      if (metadata.nextOffset !== undefined) {
        expect(text.endsWith("\n")).toBe(true);
      }

      combined += text;
      textLength = metadata.textLength ?? textLength;
      offset = metadata.nextOffset;
      pages++;
    } while (offset !== undefined);

    expect(pages).toBeGreaterThan(1);
    expect(combined.length).toEqual(textLength);
    expect(combined).toContain("Line 0");
    expect(combined).toContain("Line 49");
  });

  it("cuts a line longer than the limit", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
      text: "a".repeat(250),
    });

    const res = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
      limit: 100,
    });
    const metadata = JSON.parse(res!.result!.content![0].text ?? "{}");

    expect(res!.result!.content![1].text).toEqual("a".repeat(100));
    expect(metadata.nextOffset).toEqual(100);
  });

  it("does not split a surrogate pair between pages", async () => {
    const { user, accessToken } = await buildOAuthUser();
    const collection = await buildCollection({
      teamId: user.teamId,
      userId: user.id,
    });
    const document = await buildDocument({
      teamId: user.teamId,
      userId: user.id,
      collectionId: collection.id,
      text: `${"a".repeat(99)}😀b`,
    });

    const first = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
      limit: 100,
    });
    const firstMetadata = JSON.parse(first!.result!.content![0].text ?? "{}");

    expect(first!.result!.content![1].text).toEqual(`${"a".repeat(99)}😀`);
    expect(firstMetadata.nextOffset).toEqual(101);

    const second = await callMcpTool(server, accessToken, "fetch", {
      resource: "document",
      id: document.id,
      offset: 99,
      limit: 1,
    });
    const secondMetadata = JSON.parse(second!.result!.content![0].text ?? "{}");

    expect(second!.result!.content![1].text).toEqual("😀");
    expect(secondMetadata.nextOffset).toEqual(101);
  });
});
