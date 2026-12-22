// Adapted from codex-host apps/web-ui git-graph-layout.ts (MIT, see graph.LICENSE).
const colors = ["#407ff3", "#17a078", "#d18b20", "#a16ade", "#e25874", "#169eb6", "#879632", "#df7747"];

export function graphRows() {
  const lanes = [];
  let next = 0;
  const color = () => colors[next++ % colors.length];
  function freeLane() {
    const i = lanes.indexOf(null);
    return i === -1 ? lanes.length : i;
  }
  return (commit) => {
    const incoming = lanes.findIndex((edge) => edge?.sha === commit.sha);
    const lane = incoming === -1 ? freeLane() : incoming;
    const ink = lanes[lane]?.ink ?? color();
    const segments = [];
    for (const [i, edge] of lanes.entries()) {
      if (!edge) continue;
      if (edge.sha === commit.sha) {
        segments.push([i, 0, lane, 13, edge.ink]);
        lanes[i] = null;
      } else segments.push([i, 0, i, 26, edge.ink]);
    }
    for (const [index, sha] of commit.parents.entries()) {
      const existing = lanes.findIndex((edge) => edge?.sha === sha);
      // Keep the first parent straight unless it can rejoin a lane on the left.
      const target =
        index === 0 && (existing < 0 || existing > lane) ? lane : existing >= 0 ? existing : freeLane();
      if (!lanes[target]) lanes[target] = { sha, ink: index === 0 ? ink : color() };
      segments.push([lane, 13, target, 26, index === 0 ? ink : lanes[target].ink]);
    }
    const width = Math.max(lane + 1, lanes.length);
    while (lanes.at(-1) === null) lanes.pop();
    return { lane, ink, segments, width };
  };
}

export function drawGraph(row, step, head, merge) {
  const x = (lane) => 8 + step * lane;
  const cx = x(row.lane);
  const edges = row.segments.map(([from, y, to, end, ink]) => {
    const mid = (y + end) / 2;
    const line =
      from === to
        ? "V" + end
        : "C" + x(from) + " " + mid + " " + x(to) + " " + mid + " " + x(to) + " " + end;
    const through = y === 0 && end === 26 ? ' class="gw-through"' : "";
    return '<path' + through + ' stroke="' + ink + '" d="M' + x(from) + " " + y + line + '"/>';
  });
  return (
    '<svg aria-hidden="true" width="100%" height="26" fill="none" stroke-width="1.6">' +
    edges.join("") +
    '<circle cx="' +
    cx +
    '" cy="13" r="' +
    (head ? 5 : 3.3) +
    '" fill="' +
    (merge || head ? "var(--gw-bg)" : row.ink) +
    '" stroke="' +
    row.ink +
    '"/>' +
    (head ? '<circle cx="' + cx + '" cy="13" r="2.4" fill="' + row.ink + '"/>' : "") +
    "</svg>"
  );
}
