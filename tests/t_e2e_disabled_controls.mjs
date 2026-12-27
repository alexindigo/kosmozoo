import { assertEquals, assertThrows } from "jsr:@std/assert";
import * as BabelNS from "@babel/core";
import { createRequire } from "node:module";
const { buildParserPath, findDisabledControls, compareDisabledControls } =
  createRequire(import.meta.url)("./e2e/disabled-controls.cjs");
const Babel = BabelNS.parseSync ? BabelNS : BabelNS.default;
function parse(source, parserOpts) {
  return Babel.parseSync(source, { babelrc: false, configFile: false, parserOpts });
}
function find(source) { return findDisabledControls(source, "Control.tsx", parse); }

Deno.test("disabled finder identifies a JSX attribute and its actual line", () => {
  assertEquals(find('const x = (\n<button class="save" disabled={busy} />);'),
    [{ file: "Control.tsx", line: 2, control: 'button[class="save"]', disabled: "busy" }]);
});
Deno.test("disabled finder handles literal spreads without treating a generic spread as an attribute", () => {
  assertEquals(find('<Button {...props} {...{disabled: busy}} />').map(row => row.disabled), ["busy"]);
  assertEquals(find('<Button {...{...{["disabled"]: true}}} />').map(row => row.disabled), ["true"]);
});
Deno.test("disabled finder ignores a variable name", () => {
  assertEquals(find('const disabled = true; const x = <button title={disabled} />;'), []);
});
Deno.test("disabled finder ignores string text", () => {
  assertEquals(find('const text = "disabled=true"; const x = <p>disabled=true</p>;'), []);
});
Deno.test("disabled finder records bare attributes and multiple controls independently", () => {
  assertEquals(find('<><button disabled/><input disabled={false}/></>').map(row => [row.control, row.disabled]),
    [["button", "true"], ["input", "false"]]);
});
Deno.test("disabled approval comparison rejects unlisted, removed and duplicate controls", () => {
  const found = find('<button disabled={busy}/>');
  const approved = [{ ...found[0], approval: "approved plan" }];
  assertEquals(compareDisabledControls(found, approved), []);
  assertEquals(compareDisabledControls(found, []).length, 1);
  assertEquals(compareDisabledControls([], approved).length, 1);
  assertEquals(compareDisabledControls([...found, ...found], approved).length, 1);
  assertThrows(() => compareDisabledControls(found, found), Error, "Missing approval");
});
Deno.test("build parser path uses the locked Babel parser and rejects ambiguous versions", () => {
  assertEquals(buildParserPath({ npm: { "@babel/parser@7.29.9": {} } }, "/cache"),
    "/cache/npm/registry.npmjs.org/@babel/parser/7.29.9/lib/index.js");
  assertThrows(() => buildParserPath({ npm: {} }, "/cache"), Error, "Expected one");
  assertThrows(() => buildParserPath({ npm: { "@babel/parser@1": {}, "@babel/parser@2": {} } }, "/cache"), Error, "Expected one");
});
