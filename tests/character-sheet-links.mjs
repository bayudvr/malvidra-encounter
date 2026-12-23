import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const source = readFileSync(new URL("../src/lib/character-sheet-url.ts", import.meta.url), "utf8");
const { outputText } = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
});
const helpers = {};
new Function("exports", outputText)(helpers);
const { safeSheetUrl, externalSheetProvider } = helpers;

test("D&D Beyond share and character URLs open on the provider site", () => {
  for (const url of [
    "https://ddb.ac/characters/123/example",
    "https://www.dndbeyond.com/characters/123",
    "https://dndbeyond.com/characters/123",
  ]) assert.equal(externalSheetProvider(safeSheetUrl(url)), "D&D Beyond");
});

test("DiceCloud v1 and v2 character URLs open on the provider site", () => {
  for (const url of [
    "https://dicecloud.com/character/example",
    "https://v1.dicecloud.com/character/example",
    "https://beta.dicecloud.com/character/example",
  ]) assert.equal(externalSheetProvider(safeSheetUrl(url)), "DiceCloud");
});

test("other HTTPS hosts retain their preview and unsafe sheet URLs are rejected", () => {
  for (const url of [
    "https://docs.example.test/sheet",
    "https://dicecloud.com.example.test/sheet",
    "https://dndbeyond.com.example.test/sheet",
  ]) assert.equal(externalSheetProvider(safeSheetUrl(url)), null);

  for (const url of [
    "http://dicecloud.com/character/example",
    "javascript:alert(1)",
    "https://dicecloud.com@example.test/sheet",
  ]) assert.equal(safeSheetUrl(url), null);
});
