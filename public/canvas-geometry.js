export const minimumZoom = 0.1;
export const maximumZoom = 1.5;

export function nextZoom(scale, delta) {
  return Math.min(maximumZoom, Math.max(minimumZoom, Math.round((scale + delta) * 10) / 10));
}

export function fitCanvasAxis(position, worldStart, worldSize, canvasStart, canvasSize, blockInset) {
  const inset = Math.min(blockInset, canvasSize / 2);
  const minimum = canvasStart + inset;
  const maximum = canvasStart + canvasSize - inset;
  const center = Math.min(maximum, Math.max(minimum, worldStart + position * worldSize));
  return (center - worldStart) / worldSize;
}

export function fitCanvasView(blocks, width, height, baseZoom, onlyWhenClipped) {
  const left = Math.min(...blocks.map((block) => block.x - block.halfWidth));
  const right = Math.max(...blocks.map((block) => block.x + block.halfWidth));
  const top = Math.min(...blocks.map((block) => block.y - block.halfHeight));
  const bottom = Math.max(...blocks.map((block) => block.y + block.halfHeight));
  if (onlyWhenClipped &&
      Math.max(-left, right) * baseZoom <= width / 2 &&
      Math.max(-top, bottom) * baseZoom <= height / 2) {
    return { x: 0, y: 0, zoom: baseZoom };
  }
  const padding = 12;
  return {
    x: -(left + right) / 2,
    y: -(top + bottom) / 2,
    zoom: Math.max(minimumZoom, Math.min(
      baseZoom,
      (width - 2 * padding) / (right - left),
      (height - 2 * padding) / (bottom - top),
    )),
  };
}
