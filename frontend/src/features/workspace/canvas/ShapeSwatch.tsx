import { SWATCH_PATHS } from './entityTypes';
import type { NodeShape } from './graphView';

/** The node's figure as a small inline SVG, for the legend, inspector and navigator. */
export default function ShapeSwatch({ shape, color, size = 14 }: Readonly<{ shape: NodeShape; color: string; size?: number }>) {
  let figure;
  if (shape === 'circle') {
    figure = <circle cx={6} cy={6} r={4.9} fill={color} />;
  } else if (shape === 'square') {
    figure = <rect x={1.4} y={1.4} width={9.2} height={9.2} rx={1.6} fill={color} />;
  } else {
    figure = <path d={SWATCH_PATHS[shape]} fill={color} fillRule="evenodd" />;
  }
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden className="shrink-0">
      {figure}
    </svg>
  );
}
