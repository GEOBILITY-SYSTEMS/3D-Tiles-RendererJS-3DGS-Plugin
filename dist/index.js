// src/GaussianSplatPlugin.ts
import { SplatMesh } from "@sparkjsdev/spark";
import { Group, Matrix4 as Matrix42 } from "three";

// src/GaussianSplatLoader.ts
import { ExtSplats, SplatFileType } from "@sparkjsdev/spark";
import { Matrix4, Quaternion, Vector3 } from "three";
var _translation = new Vector3();
var _rotation = new Quaternion();
var _scale = new Vector3();
var _identityMatrix = new Matrix4();
var _tempNodeMatrix = new Matrix4();
var _textDecoder = new TextDecoder();
function parseGlb(buffer) {
  if (buffer.byteLength < 20) {
    return null;
  }
  const headerView = new DataView(buffer);
  const magic = headerView.getUint32(0, true);
  if (magic !== 1179937895) {
    return null;
  }
  const version = headerView.getUint32(4, true);
  const length = headerView.getUint32(8, true);
  if (version !== 2 || length > buffer.byteLength) {
    throw new Error("GaussianSplatPlugin: Invalid GLB header.");
  }
  let offset = 12;
  let json = null;
  let embeddedBuffer = null;
  while (offset + 8 <= length) {
    const chunkLength = headerView.getUint32(offset, true);
    const chunkType = headerView.getUint32(offset + 4, true);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkLength;
    if (chunkEnd > length) {
      throw new Error("GaussianSplatPlugin: GLB chunk is truncated.");
    }
    if (chunkType === 1313821514) {
      json = JSON.parse(
        _textDecoder.decode(new Uint8Array(buffer, chunkStart, chunkLength))
      );
    } else if (chunkType === 5130562 && embeddedBuffer === null) {
      embeddedBuffer = new Uint8Array(buffer, chunkStart, chunkLength);
    }
    offset = chunkEnd + 3 & ~3;
  }
  if (!json) {
    throw new Error("GaussianSplatPlugin: GLB JSON chunk not found.");
  }
  return {
    json,
    embeddedBuffer
  };
}
function parseGltfJson(buffer) {
  return JSON.parse(_textDecoder.decode(buffer));
}
async function resolveGltfBuffers(json, documentUri, requiredBufferIndices, loadBuffer, abortSignal, embeddedBuffer = null) {
  const bufferDefinitions = json?.buffers ?? [];
  const buffers = new Array(
    bufferDefinitions.length
  );
  const embeddedBufferIndex = embeddedBuffer !== null ? bufferDefinitions.findIndex(
    (bufferDefinition) => !bufferDefinition?.uri
  ) : -1;
  const uniqueIndices = [...new Set(requiredBufferIndices)];
  await Promise.all(
    uniqueIndices.map(async (index) => {
      throwIfAborted(abortSignal);
      const bufferDefinition = bufferDefinitions[index];
      if (!bufferDefinition) {
        throw new Error(`GaussianSplatPlugin: Missing buffer ${index}.`);
      }
      if (!bufferDefinition.uri) {
        if (index === embeddedBufferIndex && embeddedBuffer) {
          buffers[index] = embeddedBuffer;
          return;
        }
        throw new Error(
          `GaussianSplatPlugin: glTF buffer ${index} is missing a uri.`
        );
      }
      const resolvedUri = /^data:/i.test(bufferDefinition.uri) ? bufferDefinition.uri : new URL(bufferDefinition.uri, documentUri).toString();
      buffers[index] = await loadBuffer(resolvedUri, abortSignal);
    })
  );
  return buffers;
}
function getGaussianBufferViewIndex(primitive) {
  const gaussianExtension = primitive?.extensions?.KHR_gaussian_splatting;
  if (!gaussianExtension) {
    return null;
  }
  const compressionExtension = gaussianExtension.extensions?.KHR_gaussian_splatting_compression_spz_2;
  if (!compressionExtension) {
    throw new Error(
      "GaussianSplatPlugin: Raw gaussian splat primitives are no longer supported. Use KHR_gaussian_splatting_compression_spz_2."
    );
  }
  return compressionExtension.bufferView;
}
function loadGaussianPrimitiveData(json, buffers, bufferViewIndex) {
  const bufferView = json.bufferViews?.[bufferViewIndex];
  if (!bufferView) {
    throw new Error("GaussianSplatPlugin: Missing SPZ bufferView.");
  }
  const bufferIndex = bufferView.buffer ?? 0;
  const binaryChunk = buffers[bufferIndex];
  if (!binaryChunk) {
    throw new Error(
      `GaussianSplatPlugin: Missing buffer ${bufferIndex} for SPZ data.`
    );
  }
  const byteOffset = bufferView.byteOffset ?? 0;
  const byteLength = bufferView.byteLength ?? 0;
  const byteEnd = byteOffset + byteLength;
  if (byteEnd > binaryChunk.byteLength) {
    throw new Error("GaussianSplatPlugin: SPZ bufferView is truncated.");
  }
  return {
    kind: "spz",
    bytes: binaryChunk.subarray(byteOffset, byteEnd)
  };
}
function collectGaussianBufferIndices(json, sources) {
  const bufferIndices = /* @__PURE__ */ new Set();
  for (const source of sources) {
    const bufferView = json.bufferViews?.[source.data.bufferViewIndex];
    if (!bufferView) {
      throw new Error("GaussianSplatPlugin: Missing SPZ bufferView.");
    }
    bufferIndices.add(bufferView.buffer ?? 0);
  }
  return [...bufferIndices];
}
function createAbortError() {
  const error = new Error("GaussianSplatPlugin: Aborted.");
  error.name = "AbortError";
  return error;
}
function throwIfAborted(abortSignal) {
  if (abortSignal?.aborted) {
    throw createAbortError();
  }
}
function getNodeMatrix(node, target) {
  if (node.matrix) {
    target.fromArray(node.matrix);
    return target;
  }
  const t = node.translation ?? [0, 0, 0];
  const r = node.rotation ?? [0, 0, 0, 1];
  const s = node.scale ?? [1, 1, 1];
  _translation.set(...t);
  _rotation.set(...r);
  _scale.set(...s);
  return target.compose(_translation, _rotation, _scale);
}
function appendNodeDescriptors(json, nodeIndex, parentMatrix, descriptors) {
  const node = json.nodes?.[nodeIndex];
  if (!node) {
    return;
  }
  const nodeMatrix = getNodeMatrix(node, _tempNodeMatrix);
  const cumulativeMatrix = new Matrix4().multiplyMatrices(
    parentMatrix,
    nodeMatrix
  );
  if (node.mesh !== void 0) {
    const mesh = json.meshes?.[node.mesh];
    if (!mesh) {
      throw new Error(`GaussianSplatPlugin: Missing mesh ${node.mesh}.`);
    }
    for (let i = 0; i < mesh.primitives.length; i++) {
      const primitive = mesh.primitives[i];
      const bufferViewIndex = getGaussianBufferViewIndex(primitive);
      if (bufferViewIndex === null) {
        continue;
      }
      descriptors.push({
        data: {
          kind: "spz",
          bufferViewIndex
        },
        matrix: cumulativeMatrix
      });
    }
  }
  for (const childIndex of node.children ?? []) {
    appendNodeDescriptors(json, childIndex, cumulativeMatrix, descriptors);
  }
}
function buildGaussianPrimitiveSources(json) {
  const sceneIndex = json.scene ?? 0;
  const sceneDefinition = json.scenes?.[sceneIndex];
  if (!sceneDefinition) {
    return null;
  }
  const descriptors = [];
  for (const nodeIndex of sceneDefinition.nodes ?? []) {
    appendNodeDescriptors(json, nodeIndex, _identityMatrix, descriptors);
  }
  return descriptors.length > 0 ? descriptors : null;
}
function buildGaussianDescriptors(json, buffers, sources) {
  return sources.map((source) => ({
    data: loadGaussianPrimitiveData(json, buffers, source.data.bufferViewIndex),
    matrix: source.matrix
  }));
}
async function buildGaussianMeshSource(descriptor, abortSignal) {
  throwIfAborted(abortSignal);
  const extSplats = new ExtSplats({
    fileBytes: descriptor.data.bytes,
    fileType: SplatFileType.SPZ
  });
  await extSplats.initialized;
  if (abortSignal?.aborted) {
    extSplats.dispose();
    throw createAbortError();
  }
  return { extSplats };
}

// src/GaussianSplatPlugin.ts
var MAX_GAUSSIAN_MESH_INIT_CONCURRENCY = 4;
var _sceneMatrix = new Matrix42();
var _gaussianFadeValueWatched = /* @__PURE__ */ Symbol("gaussianFadeValueWatched");
function isFadeEndpoint(value) {
  return value === 0 || value === 1;
}
function getGaussianSplatOpacityFromFade(fadeIn, fadeOut) {
  if (isFadeEndpoint(fadeIn) && isFadeEndpoint(fadeOut)) {
    return fadeOut === 0 ? 1 : 0;
  }
  return Math.min(Math.max(fadeIn - fadeOut, 0), 1);
}
function getFiniteFadeValue(value) {
  const numericValue = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numericValue) ? numericValue : 0;
}
function isGaussianFadeParamsLike(value) {
  if (!value || typeof value !== "object") {
    return false;
  }
  const fadeIn = value.fadeIn;
  const fadeOut = value.fadeOut;
  return Boolean(
    fadeIn && typeof fadeIn === "object" && "value" in fadeIn && fadeOut && typeof fadeOut === "object" && "value" in fadeOut
  );
}
function watchGaussianFadeValue(fadeValue, key, state, updateOpacity) {
  let currentValue = getFiniteFadeValue(fadeValue.value);
  state[key] = currentValue;
  try {
    Object.defineProperty(fadeValue, "value", {
      configurable: true,
      enumerable: true,
      get: () => currentValue,
      set: (value) => {
        currentValue = getFiniteFadeValue(value);
        state[key] = currentValue;
        updateOpacity();
      }
    });
    fadeValue[_gaussianFadeValueWatched] = true;
  } catch {
  }
  updateOpacity();
}
function attachGaussianFadeWatcher(mesh, fadeParams) {
  const state = {
    fadeIn: getFiniteFadeValue(fadeParams.fadeIn.value),
    fadeOut: getFiniteFadeValue(fadeParams.fadeOut.value)
  };
  const updateOpacity = () => {
    mesh.opacity = getGaussianSplatOpacityFromFade(state.fadeIn, state.fadeOut);
  };
  watchGaussianFadeValue(fadeParams.fadeIn, "fadeIn", state, updateOpacity);
  watchGaussianFadeValue(fadeParams.fadeOut, "fadeOut", state, updateOpacity);
}
function createGaussianFadeMaterial(mesh) {
  const material = {
    dispose() {
    }
  };
  return new Proxy(material, {
    set(target, property, value) {
      const didSet = Reflect.set(target, property, value);
      if (isGaussianFadeParamsLike(value)) {
        attachGaussianFadeWatcher(mesh, value);
      }
      return didSet;
    }
  });
}
function makeGaussianSceneMatrix(tiles, tile) {
  const target = _sceneMatrix.identity();
  const upRotationMatrix = tiles?._upRotationMatrix;
  if (upRotationMatrix) {
    target.copy(upRotationMatrix);
  }
  const transform = tile.engineData?.transform;
  if (transform) {
    target.premultiply(transform);
  }
  return target;
}
function isAbortError(error) {
  return error instanceof Error && (error.name === "AbortError" || /aborted/i.test(error.message));
}
async function fetchArrayBufferWithPlugins(tiles, url, tile, abortSignal) {
  let processedUrl = url;
  if (tiles) {
    tiles.invokeAllPlugins((plugin) => {
      processedUrl = plugin.preprocessURL ? plugin.preprocessURL(processedUrl, tile) : processedUrl;
    });
  }
  const fetchOptions = {
    ...tiles?.fetchOptions ?? {},
    signal: abortSignal
  };
  const result = tiles ? await tiles.invokeOnePlugin(
    (plugin) => plugin.fetchData && plugin.fetchData(processedUrl, fetchOptions)
  ) : await fetch(processedUrl, fetchOptions);
  if (result instanceof Response) {
    if (!result.ok) {
      throw new Error(
        `GaussianSplatPlugin: Failed to load glTF buffer "${processedUrl}" with status ${result.status}.`
      );
    }
    return new Uint8Array(await result.arrayBuffer());
  }
  if (result instanceof ArrayBuffer) {
    return new Uint8Array(result);
  }
  if (ArrayBuffer.isView(result)) {
    return new Uint8Array(result.buffer, result.byteOffset, result.byteLength);
  }
  throw new Error(
    `GaussianSplatPlugin: Unexpected glTF buffer response for "${processedUrl}".`
  );
}
async function allSettledWithConcurrencyLimit(values, limit, callback) {
  if (values.length === 0) {
    return [];
  }
  const settled = new Array(values.length);
  let nextIndex = 0;
  const worker = async () => {
    while (true) {
      const currentIndex = nextIndex;
      if (currentIndex >= values.length) {
        return;
      }
      nextIndex++;
      try {
        const value = await callback(values[currentIndex], currentIndex);
        settled[currentIndex] = {
          status: "fulfilled",
          value
        };
      } catch (reason) {
        settled[currentIndex] = {
          status: "rejected",
          reason
        };
      }
    }
  };
  const workerCount = Math.min(limit, values.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return settled;
}
function isGaussianSplat(object) {
  return Boolean(object?.userData?.gaussianSplat);
}
function isGaussianSplatScene(scene) {
  return Boolean(scene?.userData?.gaussianSplatScene);
}
var GaussianSplatPlugin = class {
  name = "GAUSSIAN_SPLAT_PLUGIN";
  priority = 1;
  tiles = null;
  #host;
  constructor(host) {
    if (!host.sparkRenderer) {
      throw new Error(
        "GaussianSplatPlugin: host.sparkRenderer is required."
      );
    }
    this.#host = host;
  }
  init(tiles) {
    this.tiles = tiles;
  }
  dispose() {
    if (!this.tiles) return;
    const tiles = this.tiles;
    tiles.forEachLoadedModel((scene) => {
      const group = scene;
      if (isGaussianSplatScene(group)) {
        this.#disposeSplatScene(group);
      }
    });
    this.#host.sparkRenderer.setDirty();
    this.tiles = null;
  }
  disposeTile(tile) {
    const scene = tile.engineData?.scene;
    if (!isGaussianSplatScene(scene)) {
      return;
    }
    this.#disposeSplatScene(scene);
  }
  #disposeSplatScene(scene) {
    const splatMeshes = this.#getSplatMeshes(scene);
    for (const mesh of splatMeshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    scene.userData.gaussianSplatMeshes = [];
    scene.userData.gaussianSplatExtraBytes = 0;
    this.#host.sparkRenderer.setDirty();
  }
  #getSplatMeshes(scene) {
    if (isGaussianSplatScene(scene) && scene.userData.gaussianSplatMeshes) {
      return scene.userData.gaussianSplatMeshes;
    }
    const splatMeshes = [];
    scene.traverse((child) => {
      if (child !== scene && isGaussianSplat(child)) {
        splatMeshes.push(child);
      }
    });
    return splatMeshes;
  }
  async #createMeshForDescriptor(descriptor, abortSignal) {
    const source = await buildGaussianMeshSource(descriptor, abortSignal);
    if (abortSignal.aborted) {
      source.extSplats.dispose();
      throw createAbortError();
    }
    let byteLength = 0;
    const mesh = new SplatMesh({
      extSplats: source.extSplats,
      raycastable: true,
      minRaycastOpacity: 0.1
    });
    const originalMaterial = mesh.material;
    mesh.material = createGaussianFadeMaterial(mesh);
    if (originalMaterial && typeof originalMaterial.dispose === "function") {
      originalMaterial.dispose();
    }
    mesh.name = "GaussianSplatTileMesh";
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(descriptor.matrix);
    mesh.matrixWorldNeedsUpdate = true;
    mesh.visible = true;
    mesh.userData.gaussianSplat = true;
    await mesh.initialized;
    if (abortSignal.aborted) {
      mesh.dispose();
      throw createAbortError();
    }
    const ext = source.extSplats;
    if (ext.extArrays) {
      byteLength = (ext.extArrays[0]?.byteLength ?? 0) + (ext.extArrays[1]?.byteLength ?? 0);
    }
    for (const tex of ext.textures) {
      const texData = tex?.image?.data;
      if (texData && "byteLength" in texData) {
        byteLength += texData.byteLength;
      }
    }
    if (ext.extra) {
      for (const value of Object.values(ext.extra)) {
        if (ArrayBuffer.isView(value)) {
          byteLength += value.byteLength;
        }
      }
    }
    return {
      mesh,
      byteLength
    };
  }
  parseTile(buffer, tile, extension, uri, abortSignal) {
    const normalizedExtension = extension.toLowerCase();
    if (!/^(gltf|glb)$/.test(normalizedExtension)) {
      return null;
    }
    const tiles = this.tiles;
    let json;
    let embeddedBuffer = null;
    if (normalizedExtension === "glb") {
      const glb = parseGlb(buffer);
      if (!glb) {
        return null;
      }
      json = glb.json;
      embeddedBuffer = glb.embeddedBuffer;
    } else {
      json = parseGltfJson(buffer);
    }
    const sources = buildGaussianPrimitiveSources(json);
    if (!sources) {
      return null;
    }
    const requiredBufferIndices = collectGaussianBufferIndices(json, sources);
    return (async () => {
      const buffers = await resolveGltfBuffers(
        json,
        uri,
        requiredBufferIndices,
        (bufferUri, signal) => fetchArrayBufferWithPlugins(
          tiles,
          bufferUri,
          tile,
          signal ?? abortSignal
        ),
        abortSignal,
        embeddedBuffer
      );
      if (abortSignal.aborted) {
        return null;
      }
      const descriptors = buildGaussianDescriptors(json, buffers, sources);
      if (abortSignal.aborted) {
        return null;
      }
      const sceneMatrix = makeGaussianSceneMatrix(this.tiles, tile);
      const scene = new Group();
      scene.name = "GaussianSplatScene";
      scene.userData.gaussianSplatScene = true;
      scene.applyMatrix4(sceneMatrix);
      scene.matrixAutoUpdate = false;
      const settled = await allSettledWithConcurrencyLimit(
        descriptors,
        MAX_GAUSSIAN_MESH_INIT_CONCURRENCY,
        (descriptor) => this.#createMeshForDescriptor(descriptor, abortSignal)
      );
      const results = [];
      let firstError = null;
      for (const outcome of settled) {
        if (outcome.status === "fulfilled") {
          results.push(outcome.value);
        } else if (!firstError && !isAbortError(outcome.reason)) {
          firstError = outcome.reason;
        }
      }
      if (abortSignal.aborted || firstError) {
        for (const { mesh } of results) {
          mesh.removeFromParent();
          mesh.dispose();
        }
        if (abortSignal.aborted) {
          return null;
        }
        console.error(
          "GaussianSplatPlugin: Failed to parse gaussian tile",
          firstError
        );
        throw firstError;
      }
      let totalByteLength = 0;
      scene.userData.gaussianSplatMeshes = results.map(({ mesh }) => mesh);
      for (const { mesh, byteLength } of results) {
        scene.add(mesh);
        totalByteLength += byteLength;
      }
      scene.userData.gaussianSplatExtraBytes = totalByteLength;
      tile.engineData.scene = scene;
      tile.engineData.geometry = [];
      tile.engineData.materials = [];
      tile.engineData.textures = [];
      this.#host.sparkRenderer.setDirty();
      return scene;
    })();
  }
  calculateBytesUsed(_tile, scene) {
    return scene?.userData?.gaussianSplatExtraBytes ?? 0;
  }
};
export {
  GaussianSplatPlugin,
  isGaussianSplat,
  isGaussianSplatScene
};
