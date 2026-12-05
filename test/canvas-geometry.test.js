import assert from "node:assert/strict";
import { test } from "node:test";
import { fitCanvasAxis, minimumZoom, nextZoom } from "../public/canvas-geometry.js";

test("a dragged block can reach either visible canvas edge at any zoom", () => {
  const canvasStart = 200;
  const canvasSize = 600;
  for (const scale of [0.1, 1, 1.5]) {
    const worldSize = canvasSize * scale;
    const worldStart = canvasStart + (canvasSize - worldSize) / 2;
    const inset = 66 * scale;
    const center = (position) => worldStart + worldSize * fitCanvasAxis(
      position, worldStart, worldSize, canvasStart, canvasSize, inset,
    );
    assert.ok(Math.abs(center(-100) - (canvasStart + inset)) < 0.001);
    assert.ok(Math.abs(center(100) - (canvasStart + canvasSize - inset)) < 0.001);
    assert.equal(center(0.5), canvasStart + canvasSize / 2);
  }
});

test("a block larger than the available canvas is centered", () => {
  assert.equal(fitCanvasAxis(-4, 0, 40, 0, 40, 66), 0.5);
});

test("zoom reaches and stops at 10 percent", () => {
  let scale = 1;
  for (let click = 0; click < 9; click++) scale = nextZoom(scale, -0.1);
  assert.equal(scale, 0.1);
  assert.equal(nextZoom(scale, -0.1), minimumZoom);
  assert.equal(nextZoom(scale, 0.1), 0.2);
});
