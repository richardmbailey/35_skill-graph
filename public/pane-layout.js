export function enableLogResize(panes, splitter, log) {
  const key = "skill-arcade-log-height";
  let preferredHeight = Number(localStorage.getItem(key)) || 125;
  let drag;

  function limits() {
    const style = getComputedStyle(panes);
    const minimum = parseFloat(style.getPropertyValue("--log-min"));
    const canvasMinimum = parseFloat(style.getPropertyValue("--canvas-min"));
    return { minimum, maximum: Math.max(minimum, panes.clientHeight - splitter.offsetHeight - canvasMinimum) };
  }

  function applyHeight() {
    const { minimum, maximum } = limits();
    const height = Math.round(Math.min(maximum, Math.max(minimum, preferredHeight)));
    panes.style.setProperty("--log-height", height + "px");
    splitter.setAttribute("aria-valuemin", minimum);
    splitter.setAttribute("aria-valuemax", maximum);
    splitter.setAttribute("aria-valuenow", height);
    splitter.setAttribute("aria-valuetext", `Execution log ${height} pixels high`);
  }

  splitter.onpointerdown = (event) => {
    if (event.button !== 0) return;
    drag = { y: event.clientY, height: log.offsetHeight };
    splitter.setPointerCapture(event.pointerId);
  };
  splitter.onpointermove = (event) => {
    if (!drag) return;
    const { minimum, maximum } = limits();
    preferredHeight = Math.min(maximum, Math.max(minimum, drag.height + drag.y - event.clientY));
    applyHeight();
  };
  splitter.onlostpointercapture = () => {
    drag = null;
    localStorage.setItem(key, String(preferredHeight));
  };
  splitter.onkeydown = (event) => {
    const { minimum, maximum } = limits();
    const height = log.offsetHeight;
    const next = { ArrowUp: height + 24, ArrowDown: height - 24, Home: maximum, End: minimum }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    preferredHeight = Math.min(maximum, Math.max(minimum, next));
    applyHeight();
    localStorage.setItem(key, String(preferredHeight));
  };
  new ResizeObserver(applyHeight).observe(panes);
  applyHeight();
}
