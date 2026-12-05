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
