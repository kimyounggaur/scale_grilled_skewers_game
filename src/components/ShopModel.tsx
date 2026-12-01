'use client';

import Image from 'next/image';
import { useEffect, useId, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import { ChevronLeft, ChevronRight, RotateCcw, X } from 'lucide-react';
import { art } from '../art/manifest';
import { SHOP_MODEL } from '../lib/strings';
import './shop-model.css';

type Vector3 = [number, number, number];
type Matrix4 = number[];
type Accessor = { bufferView?: number; byteOffset?: number; componentType: number; count: number; type: string; sparse?: unknown };
type BufferView = { buffer: number; byteOffset?: number; byteLength: number; byteStride?: number };
type Material = { doubleSided?: boolean; pbrMetallicRoughness?: { baseColorFactor?: number[]; metallicFactor?: number; roughnessFactor?: number; baseColorTexture?: unknown } };
type Primitive = { attributes: Record<string, number>; indices?: number; material?: number; mode?: number };
type Node = { mesh?: number; children?: number[]; matrix?: number[]; translation?: number[]; rotation?: number[]; scale?: number[] };
type Model = {
  asset: { version: string }; scene?: number; scenes: Array<{ nodes: number[] }>;
  nodes: Node[]; meshes: Array<{ primitives: Primitive[] }>; accessors: Accessor[];
  bufferViews: BufferView[]; buffers: Array<{ byteLength: number; uri?: string }>;
  materials?: Material[]; extensionsRequired?: string[];
};
type Mesh = { positions: Float32Array; normals: Float32Array; indices: Uint16Array | Uint32Array; color: number[]; metallic: number; roughness: number; doubleSided: boolean };
type Part = Mesh & { positionBuffer: WebGLBuffer; normalBuffer: WebGLBuffer; indexBuffer: WebGLBuffer };
type Viewer = { rotate: (yaw: number, pitch: number) => void; reset: () => void; dispose: () => void };

const identity = (): Matrix4 => [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
const INITIAL_YAW = Math.atan(.51);
const INITIAL_PITCH = Math.atan(.58 / Math.hypot(.51, 1));

function multiply(a: Matrix4, b: Matrix4): Matrix4 {
  const result = Array<number>(16).fill(0);
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      for (let k = 0; k < 4; k++) result[column * 4 + row]! += a[k * 4 + row]! * b[column * 4 + k]!;
    }
  }
  return result;
}

function transform(node: Node): Matrix4 {
  if (node.matrix) {
    if (node.matrix.length !== 16 || node.matrix.some(value => !Number.isFinite(value))) throw new Error('Invalid node matrix');
    return node.matrix;
  }
  const [x = 0, y = 0, z = 0, w = 1] = node.rotation ?? [];
  const [sx = 1, sy = 1, sz = 1] = node.scale ?? [];
  const [tx = 0, ty = 0, tz = 0] = node.translation ?? [];
  return [
    (1 - 2 * (y * y + z * z)) * sx, 2 * (x * y + z * w) * sx, 2 * (x * z - y * w) * sx, 0,
    2 * (x * y - z * w) * sy, (1 - 2 * (x * x + z * z)) * sy, 2 * (y * z + x * w) * sy, 0,
    2 * (x * z + y * w) * sz, 2 * (y * z - x * w) * sz, (1 - 2 * (x * x + y * y)) * sz, 0,
    tx, ty, tz, 1,
  ];
}

/** This bundled scene uses solid glTF materials and indexed triangle meshes. */
function readModel(bytes: ArrayBuffer): Mesh[] {
  const view = new DataView(bytes);
  if (bytes.byteLength < 28 || view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== bytes.byteLength) throw new Error('Invalid GLB');
  let model: Model | undefined;
  let binary: DataView | undefined;
  for (let offset = 12; offset < bytes.byteLength;) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const start = offset + 8;
    if (length % 4 || start + length > bytes.byteLength) throw new Error('Invalid GLB chunk');
    if (type === 0x4e4f534a) model = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, start, length))) as Model;
    if (type === 0x004e4942) binary = new DataView(bytes, start, length);
    offset = start + length;
  }
  if (!model || !binary || model.asset.version !== '2.0' || model.extensionsRequired?.length || model.buffers.length !== 1 || model.buffers[0]?.uri) throw new Error('Unsupported GLB');
  const data = model;
  const bin = binary;
  const componentBytes: Record<number, number> = { 5121: 1, 5123: 2, 5125: 4, 5126: 4 };
  function accessor(index: number, expectedType: string): number[] {
    const a = data.accessors[index];
    const b = a?.bufferView === undefined ? undefined : data.bufferViews[a.bufferView];
    if (!a || !b || a.sparse || a.type !== expectedType || b.buffer !== 0) throw new Error('Unsupported accessor');
    const width = expectedType === 'VEC3' ? 3 : 1;
    const size = componentBytes[a.componentType];
    const stride = b.byteStride ?? width * (size ?? 0);
    const start = (b.byteOffset ?? 0) + (a.byteOffset ?? 0);
    if (!size || !Number.isInteger(a.count) || a.count < 1 || stride < size * width || start < 0 || start + (a.count - 1) * stride + size * width > Math.min(bin.byteLength, (b.byteOffset ?? 0) + b.byteLength)) throw new Error('Invalid accessor bounds');
    const result: number[] = [];
    for (let i = 0; i < a.count; i++) {
      for (let j = 0; j < width; j++) {
        const offset = start + stride * i + size * j;
        const value = a.componentType === 5126 ? bin.getFloat32(offset, true) : a.componentType === 5125 ? bin.getUint32(offset, true) : a.componentType === 5123 ? bin.getUint16(offset, true) : bin.getUint8(offset);
        if (!Number.isFinite(value)) throw new Error('Nonfinite geometry');
        result.push(value);
      }
    }
    return result;
  }
  const result: Mesh[] = [];
  const visited = new Set<number>();
  const minimum = [Infinity, Infinity, Infinity];
  const maximum = [-Infinity, -Infinity, -Infinity];
  function visit(index: number, parent: Matrix4) {
    if (visited.has(index)) throw new Error('Repeated GLB node');
    visited.add(index);
    const node = data.nodes[index];
    if (!node) throw new Error('Missing GLB node');
    const matrix = multiply(parent, transform(node));
    // Cofactors are the inverse transpose up to a common determinant.
    const a = matrix[0]!, b = matrix[4]!, c = matrix[8]!;
    const d = matrix[1]!, e = matrix[5]!, f = matrix[9]!;
    const g = matrix[2]!, h = matrix[6]!, i = matrix[10]!;
    const cofactor = [e * i - f * h, f * g - d * i, d * h - e * g, c * h - b * i, a * i - c * g, b * g - a * h, b * f - c * e, c * d - a * f, a * e - b * d];
    const determinant = a * cofactor[0]! + b * cofactor[1]! + c * cofactor[2]!;
    if (Math.abs(determinant) < 1e-12) throw new Error('Collapsed node');
    if (node.mesh !== undefined) {
      const mesh = data.meshes[node.mesh];
      if (!mesh) throw new Error('Missing GLB mesh');
      for (const primitive of mesh.primitives) {
        if ((primitive.mode ?? 4) !== 4 || primitive.indices === undefined || primitive.attributes.POSITION === undefined || primitive.attributes.NORMAL === undefined) throw new Error('Unsupported primitive');
        const points = accessor(primitive.attributes.POSITION, 'VEC3');
        const normals = accessor(primitive.attributes.NORMAL, 'VEC3');
        const indices = accessor(primitive.indices, 'SCALAR');
        if (points.length !== normals.length || indices.length % 3 || indices.some(n => !Number.isInteger(n) || n < 0 || n >= points.length / 3)) throw new Error('Invalid mesh');
        const positions = new Float32Array(points.length);
        const transformedNormals = new Float32Array(points.length);
        for (let vertex = 0; vertex < points.length; vertex += 3) {
          const x = points[vertex]!, y = points[vertex + 1]!, z = points[vertex + 2]!;
          const nx = normals[vertex]!, ny = normals[vertex + 1]!, nz = normals[vertex + 2]!;
          const normal = [cofactor[0]! * nx + cofactor[1]! * ny + cofactor[2]! * nz, cofactor[3]! * nx + cofactor[4]! * ny + cofactor[5]! * nz, cofactor[6]! * nx + cofactor[7]! * ny + cofactor[8]! * nz];
          const normalLength = Math.hypot(...normal) * Math.sign(determinant);
          for (let axis = 0; axis < 3; axis++) {
            const value = matrix[axis]! * x + matrix[axis + 4]! * y + matrix[axis + 8]! * z + matrix[axis + 12]!;
            positions[vertex + axis] = value;
            transformedNormals[vertex + axis] = normal[axis]! / (normalLength || 1);
            minimum[axis] = Math.min(minimum[axis]!, value);
            maximum[axis] = Math.max(maximum[axis]!, value);
          }
        }
        const material = primitive.material === undefined ? undefined : data.materials?.[primitive.material];
        const pbr = material?.pbrMetallicRoughness;
        if (pbr?.baseColorTexture) throw new Error('Textured model is unsupported');
        const color = pbr?.baseColorFactor ?? [1, 1, 1, 1];
        if (color.length !== 4 || color.some(value => !Number.isFinite(value)) || color[3]! < 1) throw new Error('Unsupported material');
        const wideIndices = indices.some(value => value > 65535);
        result.push({ positions, normals: transformedNormals, indices: wideIndices ? new Uint32Array(indices) : new Uint16Array(indices), color, metallic: pbr?.metallicFactor ?? 1, roughness: pbr?.roughnessFactor ?? 1, doubleSided: material?.doubleSided ?? false });
      }
    }
    for (const child of node.children ?? []) visit(child, matrix);
  }
  const scene = data.scenes[data.scene ?? 0];
  if (!scene) throw new Error('Missing GLB scene');
  for (const node of scene.nodes) visit(node, identity());
  const size = Math.max(...maximum.map((value, axis) => value - minimum[axis]!));
  if (!result.length || !Number.isFinite(size) || size <= 0) throw new Error('Empty GLB scene');
  const center = maximum.map((value, axis) => (value + minimum[axis]!) / 2);
  for (const mesh of result) {
    for (let i = 0; i < mesh.positions.length; i++) mesh.positions[i] = (mesh.positions[i]! - center[i % 3]!) / size;
  }
  return result;
}

const vertexSource = `
attribute vec3 aPosition;
attribute vec3 aNormal;
uniform mat4 uCamera;
varying vec3 vNormal;
void main() {
  vNormal = aNormal;
  gl_Position = uCamera * vec4(aPosition, 1.0);
}`;
const fragmentSource = `
precision mediump float;
varying vec3 vNormal;
uniform vec4 uColor;
uniform float uMetallic;
uniform float uRoughness;
uniform vec3 uEye;
void main() {
  vec3 n = normalize(vNormal) * (gl_FrontFacing ? 1.0 : -1.0);
  vec3 key = normalize(vec3(-0.65, 1.0, 1.0));
  vec3 fill = normalize(vec3(1.0, 0.5, 0.8));
  vec3 rim = normalize(vec3(0.3, 0.8, -1.0));
  float diffuse = 0.49 + 0.64 * max(dot(n, key), 0.0) + 0.19 * max(dot(n, fill), 0.0);
  vec3 linear = uColor.rgb * diffuse * (1.0 - uMetallic * 0.22);
  float specular = pow(max(dot(n, normalize(key + uEye)), 0.0), mix(70.0, 8.0, uRoughness));
  linear += specular * mix(vec3(0.10), uColor.rgb * 0.6, uMetallic);
  linear += max(dot(n, rim), 0.0) * uColor.rgb * 0.14;
  linear = linear / (vec3(1.0) + linear * 0.18);
  vec3 srgb = mix(12.92 * linear, 1.055 * pow(max(linear, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), linear));
  gl_FragColor = vec4(clamp(srgb, 0.0, 1.0), uColor.a);
}`;

function createProgram(gl: WebGLRenderingContext): WebGLProgram {
  const program = gl.createProgram();
  if (!program) throw new Error('Unable to create program');
  const shaders: WebGLShader[] = [];
  try {
    for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error('Unable to create shader');
      shaders.push(shader);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('Unable to compile shader');
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('Unable to link shader');
    return program;
  } catch (error) {
    gl.deleteProgram(program);
    throw error;
  } finally {
    for (const shader of shaders) gl.deleteShader(shader);
  }
}

function createViewer(canvas: HTMLCanvasElement, meshes: Mesh[], failed: () => void): Viewer {
  const gl = canvas.getContext('webgl', { alpha: true, antialias: true, powerPreference: 'low-power', preserveDrawingBuffer: false });
  if (!gl) throw new Error('WebGL is unavailable');
  let program: WebGLProgram | undefined;
  const buffers: WebGLBuffer[] = [];
  let resize: ResizeObserver | undefined;
  let frame = 0;
  let disposed = false;
  let yaw = INITIAL_YAW;
  let pitch = INITIAL_PITCH;
  const contextLost = (event: Event) => { event.preventDefault(); failed(); };
  function dispose() {
    disposed = true;
    cancelAnimationFrame(frame);
    resize?.disconnect();
    canvas.removeEventListener('webglcontextlost', contextLost);
    for (const buffer of buffers) gl!.deleteBuffer(buffer);
    if (program) gl!.deleteProgram(program);
    gl!.getExtension('WEBGL_lose_context')?.loseContext();
  }
  try {
    program = createProgram(gl);
    const indexExtension = gl.getExtension('OES_element_index_uint');
    function buffer(target: number, data: Float32Array | Uint16Array | Uint32Array) {
      const created = gl!.createBuffer();
      if (!created) throw new Error('Unable to allocate mesh');
      buffers.push(created);
      gl!.bindBuffer(target, created);
      gl!.bufferData(target, data, gl!.STATIC_DRAW);
      return created;
    }
    const parts: Part[] = meshes.map(mesh => {
      if (mesh.indices instanceof Uint32Array && !indexExtension) throw new Error('Unsupported index size');
      return { ...mesh, positionBuffer: buffer(gl.ARRAY_BUFFER, mesh.positions), normalBuffer: buffer(gl.ARRAY_BUFFER, mesh.normals), indexBuffer: buffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices) };
    });
    const position = gl.getAttribLocation(program, 'aPosition');
    const normal = gl.getAttribLocation(program, 'aNormal');
    const camera = gl.getUniformLocation(program, 'uCamera');
    const color = gl.getUniformLocation(program, 'uColor');
    const metallic = gl.getUniformLocation(program, 'uMetallic');
    const roughness = gl.getUniformLocation(program, 'uRoughness');
    const eye = gl.getUniformLocation(program, 'uEye');
    gl.useProgram(program);
    gl.enable(gl.DEPTH_TEST);
    gl.enableVertexAttribArray(position);
    gl.enableVertexAttribArray(normal);
    gl.clearColor(0, 0, 0, 0);
    function draw() {
      if (disposed || gl!.isContextLost()) return;
      const width = canvas.clientWidth, height = canvas.clientHeight;
      if (!width || !height) return;
      const ratio = Math.min(window.devicePixelRatio || 1, 1.75, 1600 / width, 1300 / height);
      canvas.width = Math.round(width * ratio);
      canvas.height = Math.round(height * ratio);
      gl!.viewport(0, 0, canvas.width, canvas.height);
      gl!.clear(gl!.COLOR_BUFFER_BIT | gl!.DEPTH_BUFFER_BIT);
      const direction: Vector3 = [Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch)];
      const right: Vector3 = [Math.cos(yaw), 0, -Math.sin(yaw)];
      const up: Vector3 = [-Math.sin(yaw) * Math.sin(pitch), Math.cos(pitch), -Math.cos(yaw) * Math.sin(pitch)];
      let left = Infinity, bottom = Infinity, rightEdge = -Infinity, top = -Infinity;
      for (const mesh of meshes) {
        for (let i = 0; i < mesh.positions.length; i += 3) {
          const x = mesh.positions[i]!, y = mesh.positions[i + 1]!, z = mesh.positions[i + 2]!;
          const horizontal = right[0] * x + right[1] * y + right[2] * z;
          const vertical = up[0] * x + up[1] * y + up[2] * z;
          left = Math.min(left, horizontal); rightEdge = Math.max(rightEdge, horizontal);
          bottom = Math.min(bottom, vertical); top = Math.max(top, vertical);
        }
      }
      const aspect = canvas.width / canvas.height;
      const halfHeight = Math.max((top - bottom) / 2, (rightEdge - left) / (aspect * 2)) * 1.13;
      const sx = 1 / (halfHeight * aspect), sy = 1 / halfHeight;
      gl!.uniformMatrix4fv(camera, false, new Float32Array([
        right[0] * sx, up[0] * sy, -direction[0] * .5, 0,
        right[1] * sx, up[1] * sy, -direction[1] * .5, 0,
        right[2] * sx, up[2] * sy, -direction[2] * .5, 0,
        -(left + rightEdge) * sx / 2, -(bottom + top) * sy / 2, 0, 1,
      ]));
      gl!.uniform3fv(eye, direction);
      for (const part of parts) {
        if (part.doubleSided) gl!.disable(gl!.CULL_FACE); else gl!.enable(gl!.CULL_FACE);
        gl!.bindBuffer(gl!.ARRAY_BUFFER, part.positionBuffer);
        gl!.vertexAttribPointer(position, 3, gl!.FLOAT, false, 0, 0);
        gl!.bindBuffer(gl!.ARRAY_BUFFER, part.normalBuffer);
        gl!.vertexAttribPointer(normal, 3, gl!.FLOAT, false, 0, 0);
        gl!.bindBuffer(gl!.ELEMENT_ARRAY_BUFFER, part.indexBuffer);
        gl!.uniform4fv(color, part.color);
        gl!.uniform1f(metallic, part.metallic);
        gl!.uniform1f(roughness, part.roughness);
        gl!.drawElements(gl!.TRIANGLES, part.indices.length, part.indices instanceof Uint32Array ? gl!.UNSIGNED_INT : gl!.UNSIGNED_SHORT, 0);
      }
      if (gl!.getError() !== gl!.NO_ERROR) throw new Error('Unable to render model');
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        try { draw(); } catch { failed(); }
      });
    }
    canvas.addEventListener('webglcontextlost', contextLost);
    resize = new ResizeObserver(schedule);
    resize.observe(canvas);
    draw();
    return {
      rotate(deltaYaw, deltaPitch) { yaw += deltaYaw; pitch = Math.max(.05, Math.min(1.15, pitch + deltaPitch)); schedule(); },
      reset() { yaw = INITIAL_YAW; pitch = INITIAL_PITCH; schedule(); },
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

export function ShopModel() {
  const [phase, setPhase] = useState<'poster' | 'loading' | 'ready' | 'error'>('poster');
  const canvas = useRef<HTMLCanvasElement>(null);
  const viewer = useRef<Viewer | null>(null);
  const drag = useRef<{ pointer: number; x: number; y: number } | null>(null);
  const instructionsId = useId();
  const active = phase === 'loading' || phase === 'ready';
  useEffect(() => {
    if (!active || !canvas.current) return;
    const controller = new AbortController();
    let disposed = false;
    const fail = () => { if (!disposed) setPhase('error'); };
    const target = canvas.current;
    void fetch(art.models.exterior, { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Model request failed');
        return response.arrayBuffer();
      })
      .then(bytes => {
        if (disposed) return;
        viewer.current = createViewer(target, readModel(bytes), fail);
        if (!disposed) setPhase('ready');
      })
      .catch(error => { if (!disposed && (error as Error).name !== 'AbortError') fail(); });
    return () => {
      disposed = true;
      controller.abort();
      drag.current = null;
      viewer.current?.dispose();
      viewer.current = null;
    };
  }, [active]);
  function pointerDown(event: PointerEvent<HTMLCanvasElement>) {
    if (!viewer.current || !event.isPrimary || event.button !== 0) return;
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  }
  function pointerMove(event: PointerEvent<HTMLCanvasElement>) {
    const before = drag.current;
    if (!before || before.pointer !== event.pointerId) return;
    viewer.current?.rotate((before.x - event.clientX) * .008, (event.clientY - before.y) * .006);
    drag.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
  }
  function pointerUp(event: PointerEvent<HTMLCanvasElement>) {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  function keyboard(event: KeyboardEvent<HTMLCanvasElement>) {
    const deltas: Record<string, [number, number]> = { ArrowLeft: [-.15, 0], ArrowRight: [.15, 0], ArrowUp: [0, .1], ArrowDown: [0, -.1] };
    const delta = deltas[event.key];
    if (!delta || !viewer.current) return;
    event.preventDefault();
    viewer.current.rotate(...delta);
  }
  return <div className={`shop-model ${phase === 'ready' ? 'shop-model-ready' : ''}`}>
    <Image className="shop-model-poster" src={art.scenes.exterior} fill sizes="(min-width: 900px) 600px, 95vw" alt={SHOP_MODEL.label} priority />
    {active && <canvas ref={canvas} className="shop-model-canvas" role="img" aria-hidden={phase !== 'ready'} tabIndex={phase === 'ready' ? 0 : -1} aria-label={SHOP_MODEL.label} aria-describedby={instructionsId} onPointerDown={pointerDown} onPointerMove={pointerMove} onPointerUp={pointerUp} onPointerCancel={pointerUp} onLostPointerCapture={() => { drag.current = null; }} onKeyDown={keyboard} />}
    {phase === 'ready' ? <>
      <div className="shop-model-controls">
        <button type="button" aria-label={SHOP_MODEL.left} title={SHOP_MODEL.left} onClick={() => viewer.current?.rotate(-.2, 0)}><ChevronLeft size={19} aria-hidden="true" /></button>
        <button type="button" aria-label={SHOP_MODEL.right} title={SHOP_MODEL.right} onClick={() => viewer.current?.rotate(.2, 0)}><ChevronRight size={19} aria-hidden="true" /></button>
        <button type="button" aria-label={SHOP_MODEL.reset} title={SHOP_MODEL.reset} onClick={() => viewer.current?.reset()}><RotateCcw size={17} aria-hidden="true" /></button>
        <button type="button" aria-label={SHOP_MODEL.close} title={SHOP_MODEL.close} onClick={() => setPhase('poster')}><X size={18} aria-hidden="true" /></button>
      </div>
      <p className="shop-model-instructions" id={instructionsId}>{SHOP_MODEL.instructions}</p>
    </> : <div className="shop-model-start">
      {phase !== 'loading' && <button type="button" className="button secondary" onClick={() => setPhase('loading')}>{SHOP_MODEL.activate}</button>}
      {phase === 'loading' && <p role="status">{SHOP_MODEL.loading}</p>}
      {phase === 'error' && <p role="status">{SHOP_MODEL.unavailable}</p>}
    </div>}
  </div>;
}
