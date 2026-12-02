/**
 * Drawing Semantic Model (DSM): the normalized, backend-independent representation of a
 * drawing. Both the AutoCAD add-in (C#) and the offline DXF reader produce this shape,
 * so everything downstream (query, semantics, rendering, tools) is backend-agnostic.
 *
 * Conventions:
 *  - `h` is the AutoCAD handle (hex string) — stable identity across sessions.
 *  - All coordinates are WCS, in drawing units (see `DrawingInfo.units`).
 *  - Curves stay analytic (bulges, arc params); tessellation happens only for rendering.
 */

export type Vec2 = [number, number];
export type BBox = [Vec2, Vec2]; // [[minX,minY],[maxX,maxY]]

export interface DrawingInfo {
  id: string;
  name: string;
  source: "autocad" | "dxf" | "dwg";
  path?: string;
  units: string; // "mm", "m", "in", "ft", "unitless" ...
  unitsToMeters: number; // multiply drawing units by this to get meters (0 when unknown)
  extents: BBox | null;
  revision: number;
  header?: Record<string, string | number>;
}

export interface LayerInfo {
  name: string;
  color: number; // ACI
  linetype?: string;
  on: boolean;
  frozen: boolean;
  locked: boolean;
  plot?: boolean;
  description?: string;
  count: number;
  /** Enriched by semantic/layerStandards */
  discipline?: string;
  category?: string;
}

export interface BlockDef {
  name: string;
  basePoint: Vec2;
  /** Entities inside the definition, in block coordinates. */
  entities: Entity[];
  attrTags: string[];
  count: number;
  isXref?: boolean;
  isLayout?: boolean;
  /** Enriched by semantic/blocks */
  semanticType?: string;
  bbox?: BBox | null;
}

export type Space = "model" | "paper";

interface EntityBase {
  h: string;
  layer: string;
  space: Space;
  color?: number; // ACI; 256 = BYLAYER
  bbox?: BBox | null; // computed by geom.computeBBox, cached
  xdata?: Record<string, unknown>;
  /** Enriched semantic class, e.g. "wall", "door", "room-label", "dimension" */
  sem?: string;
  semConf?: number;
}

export interface LineEnt extends EntityBase { t: "LINE"; a: Vec2; b: Vec2 }
export interface PolylineEnt extends EntityBase {
  t: "LWPOLYLINE" | "POLYLINE";
  pts: Vec2[];
  bulges?: number[];
  closed: boolean;
  width?: number;
}
export interface ArcEnt extends EntityBase { t: "ARC"; c: Vec2; r: number; a0: number; a1: number } // degrees, CCW
export interface CircleEnt extends EntityBase { t: "CIRCLE"; c: Vec2; r: number }
export interface EllipseEnt extends EntityBase { t: "ELLIPSE"; c: Vec2; major: Vec2; ratio: number; p0: number; p1: number } // radians
export interface SplineEnt extends EntityBase { t: "SPLINE"; degree: number; ctrl: Vec2[]; knots: number[]; fit?: Vec2[]; closed: boolean }
export interface TextEnt extends EntityBase {
  t: "TEXT" | "MTEXT";
  text: string;
  pos: Vec2;
  hgt: number;
  rot: number; // degrees
  style?: string;
  width?: number; // MTEXT reference width
  attach?: number; // MTEXT attachment point 1..9
}
export interface InsertEnt extends EntityBase {
  t: "INSERT";
  block: string;
  /** Dynamic blocks: the user-facing block name (`block` is the anonymous *U variant holding the geometry). */
  effectiveName?: string;
  ins: Vec2;
  rot: number; // degrees
  scale: [number, number, number];
  attrs: Record<string, string>;
  dyn?: Record<string, string | number>;
}
export interface DimensionEnt extends EntityBase {
  t: "DIMENSION";
  dimType: string; // "linear" | "aligned" | "angular" | "radial" | "diameter" | "ordinate"
  measurement?: number;
  text?: string; // override text, "" or undefined when <>
  defPts: Vec2[];
  textPos?: Vec2;
  block?: string; // anonymous *D block holding graphics
}
export interface HatchEnt extends EntityBase {
  t: "HATCH";
  pattern: string;
  solid: boolean;
  loops: Vec2[][]; // boundary loops, tessellated
  area?: number;
}
export interface SolidEnt extends EntityBase { t: "SOLID" | "3DFACE"; pts: Vec2[] }
export interface PointEnt extends EntityBase { t: "POINT"; p: Vec2 }
export interface LeaderEnt extends EntityBase { t: "LEADER" | "MLEADER"; pts: Vec2[]; text?: string }
export interface GenericEnt extends EntityBase { t: "OTHER"; dxfType: string }

export type Entity =
  | LineEnt | PolylineEnt | ArcEnt | CircleEnt | EllipseEnt | SplineEnt | TextEnt
  | InsertEnt | DimensionEnt | HatchEnt | SolidEnt | PointEnt | LeaderEnt | GenericEnt;

export type EntityType = Entity["t"];

export interface Relation {
  type: "labels" | "hostedIn" | "dimensions" | "contains" | "adjacent";
  from: string; // handle or derived id
  to: string;
  conf: number;
  evidence?: string;
}

export interface SpaceInfo {
  id: string; // "space:<n>"
  name: string;
  number?: string;
  boundary: string; // handle of the boundary polyline/hatch
  labels: string[]; // text handles
  area: number; // drawing units²
  areaM2?: number;
  perimeter: number;
  centroid: Vec2;
  bbox: BBox;
  conf: number;
}

export interface LayoutInfo {
  name: string;
  tabOrder: number;
  blockRecord?: string;
  viewports: { h: string; center: Vec2; width: number; height: number; viewCenter: Vec2; viewHeight: number; scale?: number }[];
}

export interface Dsm {
  drawing: DrawingInfo;
  layers: LayerInfo[];
  blocks: BlockDef[];
  entities: Entity[];
  layouts: LayoutInfo[];
  relations: Relation[];
  spaces: SpaceInfo[];
}

/** Paged list envelope used by all list-returning tools. */
export interface Page<T> {
  items: T[];
  total: number;
  truncated: boolean;
  nextCursor?: string;
}
