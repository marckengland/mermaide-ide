import { expect, it } from "vitest";
import { checkText, fileKind } from "../src/validate.ts";

it("validates versioned research settings with secret references and rendering off by default", () => {
  const kind = fileKind("settings/research.yaml"); expect(kind?.schema).toBe("research");
  expect(checkText("version: 1\nsearch:\n  provider: brave\n  apiKey: '$env:BRAVE_API_KEY'\n", kind!)).toMatchObject({ ok: true });
  expect(checkText("version: 1\nsearch:\n  provider: brave\n  apiKey: literal-secret\n", kind!)).toMatchObject({ ok: false });
  expect(checkText("version: 1\nrendering:\n  enabled: true\n", kind!)).toMatchObject({ ok: false });
  expect(checkText("version: 1\nsearch:\n  provider: searxng\n  endpoint: http://127.0.0.1:8888/search\n", kind!)).toMatchObject({ ok: true });
});
