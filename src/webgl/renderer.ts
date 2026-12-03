import { cameraViewProj, type OrbitCamera } from '../core/camera';
import type { SurfaceGeometry } from '../core/geometry';
import { buildOverlayParts, type OverlayPart, type OverlayState } from './overlayGeometry';

/**
 * Raw WebGL renderer (WebGL2 with a WebGL1 + OES_element_index_uint fallback).
 * Draws the extracted exposed-face mesh with simple lambert shading and a
 * flat-colour pass for interaction overlays (wireframes / translucent quads).
 * No three.js or external modelling service.
 */

const SOLID_VS = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec3 aColor;
uniform mat4 uMVP;
varying vec3 vNormal;
varying vec3 vColor;
void main() {
  vNormal = aNormal;
  vColor = aColor;
  gl_Position = uMVP * vec4(aPosition, 1.0);
}`;

const SOLID_FS = `
precision mediump float;
varying vec3 vNormal;
varying vec3 vColor;
uniform vec3 uLightDir;
uniform float uBakeMode;
void main() {
  vec3 n = normalize(vNormal);
  float d = max(dot(n, normalize(uLightDir)), 0.0);
  float shade = 0.52 + 0.48 * d;
  // In bake preview the colour already encodes the solved light field, so the
  // directional lamp must not be applied a second time.
  vec3 col = mix(vColor * shade, vColor, uBakeMode);
  gl_FragColor = vec4(col, 1.0);
}`;

const FLAT_VS = `
attribute vec3 aPosition;
uniform mat4 uMVP;
void main() { gl_Position = uMVP * vec4(aPosition, 1.0); }`;

const FLAT_FS = `
precision mediump float;
uniform vec4 uColor;
void main() { gl_FragColor = uColor; }`;

interface MeshBuffers {
  position: WebGLBuffer;
  normal: WebGLBuffer;
  color: WebGLBuffer;
  index: WebGLBuffer;
}

interface OverlayBuffer {
  part: OverlayPart;
  buffer: WebGLBuffer;
  count: number;
}

function compileShader(gl: WebGLRenderingContext | WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type);
  if (!sh) throw new Error('无法创建着色器');
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) ?? '未知着色器错误';
    gl.deleteShader(sh);
    throw new Error(`着色器编译失败: ${log}`);
  }
  return sh;
}

function linkProgram(gl: WebGLRenderingContext | WebGL2RenderingContext, vs: string, fs: string): WebGLProgram {
  const p = gl.createProgram();
  if (!p) throw new Error('无法创建程序');
  gl.attachShader(p, compileShader(gl, gl.VERTEX_SHADER, vs));
  gl.attachShader(p, compileShader(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(p) ?? '未知链接错误';
    gl.deleteProgram(p);
    throw new Error(`程序链接失败: ${log}`);
  }
  return p;
}

export class VoxelRenderer {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGL2RenderingContext | WebGLRenderingContext;
  private readonly isGL2: boolean;
  private readonly indexType: number;
  private readonly solidProgram: WebGLProgram;
  private readonly flatProgram: WebGLProgram;
  private readonly solidLoc: {
    aPosition: number;
    aNormal: number;
    aColor: number;
    uMVP: WebGLUniformLocation | null;
    uLightDir: WebGLUniformLocation | null;
    uBakeMode: WebGLUniformLocation | null;
  };
  private readonly flatLoc: {
    aPosition: number;
    uMVP: WebGLUniformLocation | null;
    uColor: WebGLUniformLocation | null;
  };
  private mesh: MeshBuffers | null = null;
  private indexCount = 0;
  private overlayBuffers: OverlayBuffer[] = [];
  private bakeMode = false;

  /** When true the mesh colours are treated as baked (no directional shading). */
  setBakeMode(bake: boolean): void {
    this.bakeMode = bake;
  }

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl2 = canvas.getContext('webgl2', {
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    });
    if (gl2) {
      this.gl = gl2;
      this.isGL2 = true;
      this.indexType = gl2.UNSIGNED_INT;
    } else {
      const gl1 = canvas.getContext('webgl', { antialias: true, alpha: false });
      if (!gl1) throw new Error('当前浏览器不支持 WebGL');
      if (!gl1.getExtension('OES_element_index_uint')) {
        throw new Error('当前 WebGL 不支持 32 位索引');
      }
      this.gl = gl1;
      this.isGL2 = false;
      this.indexType = gl1.UNSIGNED_INT;
    }
    const gl = this.gl;
    this.solidProgram = linkProgram(gl, SOLID_VS, SOLID_FS);
    this.flatProgram = linkProgram(gl, FLAT_VS, FLAT_FS);
    this.solidLoc = {
      aPosition: gl.getAttribLocation(this.solidProgram, 'aPosition'),
      aNormal: gl.getAttribLocation(this.solidProgram, 'aNormal'),
      aColor: gl.getAttribLocation(this.solidProgram, 'aColor'),
      uMVP: gl.getUniformLocation(this.solidProgram, 'uMVP'),
      uLightDir: gl.getUniformLocation(this.solidProgram, 'uLightDir'),
      uBakeMode: gl.getUniformLocation(this.solidProgram, 'uBakeMode'),
    };
    this.flatLoc = {
      aPosition: gl.getAttribLocation(this.flatProgram, 'aPosition'),
      uMVP: gl.getUniformLocation(this.flatProgram, 'uMVP'),
      uColor: gl.getUniformLocation(this.flatProgram, 'uColor'),
    };
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);
    this.resize();
  }

  get webgl2(): boolean {
    return this.isGL2;
  }

  /** Match the drawing buffer to the CSS size × DPR (capped at 2). */
  resize(): void {
    const dpr = Math.min(typeof window !== 'undefined' ? window.devicePixelRatio || 1 : 1, 2);
    const w = Math.max(1, this.canvas.clientWidth || this.canvas.parentElement?.clientWidth || 1);
    const h = Math.max(1, this.canvas.clientHeight || this.canvas.parentElement?.clientHeight || 1);
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (this.canvas.width !== bw || this.canvas.height !== bh) {
      this.canvas.width = bw;
      this.canvas.height = bh;
    }
  }

  setGeometry(g: SurfaceGeometry): void {
    const gl = this.gl;
    if (this.mesh) {
      gl.deleteBuffer(this.mesh.position);
      gl.deleteBuffer(this.mesh.normal);
      gl.deleteBuffer(this.mesh.color);
      gl.deleteBuffer(this.mesh.index);
    }
    const position = gl.createBuffer();
    const normal = gl.createBuffer();
    const color = gl.createBuffer();
    const index = gl.createBuffer();
    if (!position || !normal || !color || !index) throw new Error('WebGL 缓冲区分配失败');
    gl.bindBuffer(gl.ARRAY_BUFFER, position);
    gl.bufferData(gl.ARRAY_BUFFER, g.positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, normal);
    gl.bufferData(gl.ARRAY_BUFFER, g.normals, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, color);
    gl.bufferData(gl.ARRAY_BUFFER, g.colors, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, g.indices, gl.STATIC_DRAW);
    this.mesh = { position, normal, color, index };
    this.indexCount = g.indices.length;
  }

  setOverlay(state: OverlayState | null): void {
    const gl = this.gl;
    for (const ob of this.overlayBuffers) gl.deleteBuffer(ob.buffer);
    this.overlayBuffers = [];
    if (!state) return;
    for (const part of buildOverlayParts(state)) {
      const buffer = gl.createBuffer();
      if (!buffer) continue;
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, part.positions, gl.STATIC_DRAW);
      this.overlayBuffers.push({ part, buffer, count: part.positions.length / 3 });
    }
  }

  private disableAttribs(): void {
    const gl = this.gl;
    for (let i = 0; i < 4; i++) gl.disableVertexAttribArray(i);
  }

  render(cam: OrbitCamera): void {
    const gl = this.gl;
    this.resize();
    gl.viewport(0, 0, this.canvas.width, this.canvas.height);
    gl.clearColor(0.043, 0.055, 0.086, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const aspect = this.canvas.width / Math.max(1, this.canvas.height);
    const vp = cameraViewProj(cam, aspect);

    // --- Solid voxel mesh ---
    if (this.mesh && this.indexCount > 0) {
      gl.useProgram(this.solidProgram);
      this.disableAttribs();
      gl.uniformMatrix4fv(this.solidLoc.uMVP, false, vp);
      gl.uniform3f(this.solidLoc.uLightDir, 0.45, 0.85, 0.55);
      if (this.solidLoc.uBakeMode) gl.uniform1f(this.solidLoc.uBakeMode, this.bakeMode ? 1 : 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.position);
      gl.enableVertexAttribArray(this.solidLoc.aPosition);
      gl.vertexAttribPointer(this.solidLoc.aPosition, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.normal);
      gl.enableVertexAttribArray(this.solidLoc.aNormal);
      gl.vertexAttribPointer(this.solidLoc.aNormal, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.mesh.color);
      gl.enableVertexAttribArray(this.solidLoc.aColor);
      gl.vertexAttribPointer(this.solidLoc.aColor, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.mesh.index);
      gl.drawElements(gl.TRIANGLES, this.indexCount, this.indexType, 0);
    }

    // --- Overlay pass ---
    if (this.overlayBuffers.length > 0) {
      gl.useProgram(this.flatProgram);
      this.disableAttribs();
      gl.uniformMatrix4fv(this.flatLoc.uMVP, false, vp);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      for (const ob of this.overlayBuffers) {
        const [r, g, b, a] = ob.part.color;
        gl.uniform4f(this.flatLoc.uColor, r, g, b, a);
        gl.bindBuffer(gl.ARRAY_BUFFER, ob.buffer);
        gl.enableVertexAttribArray(this.flatLoc.aPosition);
        gl.vertexAttribPointer(this.flatLoc.aPosition, 3, gl.FLOAT, false, 0, 0);
        if (ob.part.mode === 'lines') {
          gl.drawArrays(gl.LINES, 0, ob.count);
        } else {
          gl.drawArrays(gl.TRIANGLES, 0, ob.count);
        }
      }
      gl.disable(gl.BLEND);
    }
  }

  dispose(): void {
    const gl = this.gl;
    if (this.mesh) {
      gl.deleteBuffer(this.mesh.position);
      gl.deleteBuffer(this.mesh.normal);
      gl.deleteBuffer(this.mesh.color);
      gl.deleteBuffer(this.mesh.index);
      this.mesh = null;
    }
    for (const ob of this.overlayBuffers) gl.deleteBuffer(ob.buffer);
    this.overlayBuffers = [];
    gl.deleteProgram(this.solidProgram);
    gl.deleteProgram(this.flatProgram);
    // NB: do not lose the context here — React StrictMode remounts effects in
    // development and getContext() would return the same (now lost) context.
  }
}
