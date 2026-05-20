import {
  SparkRenderer,
  SplatEdit,
  SplatMesh,
} from '@sparkjsdev/spark';
import {
  Camera,
  Matrix4,
  Object3D,
  type Scene,
  type WebGLRenderer,
} from 'three';
import {
  isGaussianSplat,
  type SupportedSparkRendererOptions,
} from './GaussianSplatPlugin';

const _identityMatrix = new Matrix4();
const _cameraInverseWorldMatrix = new Matrix4();
const _parentInverseWorldMatrix = new Matrix4();
const _rebasedLocalMatrix = new Matrix4();

const _displayFrameInverseWorldMatrix = new Matrix4();
const _relativeRenderCameraMatrix = new Matrix4();
const _originalCameraWorldMatrix = new Matrix4();
const _originalCameraWorldInverseMatrix = new Matrix4();
const _originalCameraMatrix = new Matrix4();

type RebasedCameraRelativeRoot = {
  target: Object3D | null;
  originalMatrix: Matrix4;
  originalMatrixAutoUpdate: boolean;
};

type SparkRendererUpdateInternals = {
  updateInternal(options: {
    scene: Scene;
    camera: Camera;
    autoUpdate: boolean;
  }): Promise<void>;
};

function isGaussianSplatNode(node: Object3D): node is SplatMesh {
  return node instanceof SplatMesh || isGaussianSplat(node);
}

function isCameraRelativeEdit(
  node: Object3D,
  hasGaussianSplatAncestor: boolean,
): node is SplatEdit {
  return node instanceof SplatEdit && !hasGaussianSplatAncestor;
}

export class CameraRelativeSparkRenderer extends SparkRenderer {
  #cameraWorldSnapshot = new Matrix4();

  #lastXrHandledFrame = -1;

  #rebasedRootsPool: RebasedCameraRelativeRoot[] = [];
  #rebasedRootsCount = 0;
  #hadRebasedLastFrame = false;

  constructor(
    renderer: WebGLRenderer,
    options: SupportedSparkRendererOptions = {},
  ) {
    super({
      ...options,
      renderer,
      autoUpdate: false,
      preUpdate: false,
    });

    this.matrixAutoUpdate = false;
    this.raycast = () => {};
  }

  override onBeforeRender(
    renderer: WebGLRenderer,
    scene: Scene,
    camera: Camera,
  ) {
    const xrPresenting = renderer.xr.isPresenting;
    const updateSourceCamera = xrPresenting ? renderer.xr.getCamera() : camera;
    if (!xrPresenting) {
      camera.updateMatrixWorld(true);
    }

    const rebasedCount = this.#rebaseCameraRelativeRoots(
      scene,
      updateSourceCamera,
    );
    const hasRebased = rebasedCount > 0;
    const renderFrame = renderer.info.render.frame;
    const shouldHandleFrameState =
      !xrPresenting || this.#lastXrHandledFrame !== renderFrame;
    let restoreRenderCamera = false;

    try {
      if (shouldHandleFrameState) {
        this.#lastXrHandledFrame = renderFrame;
      }

      if (
        (hasRebased || this.#hadRebasedLastFrame) &&
        shouldHandleFrameState
      ) {
        const prevDisplay = this.display;
        const prevCurrent = this.current;

        const cameraWorldSnapshot = this.#cameraWorldSnapshot.copy(
          updateSourceCamera.matrixWorld,
        );

        _originalCameraWorldMatrix.copy(updateSourceCamera.matrixWorld);
        _originalCameraWorldInverseMatrix.copy(
          updateSourceCamera.matrixWorldInverse,
        );
        _originalCameraMatrix.copy(updateSourceCamera.matrix);
        const originalMatrixAutoUpdate = updateSourceCamera.matrixAutoUpdate;
        const originalMatrixWorldAutoUpdate =
          updateSourceCamera.matrixWorldAutoUpdate;
        const originalMatrixWorldNeedsUpdate =
          updateSourceCamera.matrixWorldNeedsUpdate;

        try {
          updateSourceCamera.matrixAutoUpdate = false;
          updateSourceCamera.matrixWorldAutoUpdate = false;
          updateSourceCamera.matrix.copy(_identityMatrix);
          updateSourceCamera.matrixWorld.copy(_identityMatrix);
          updateSourceCamera.matrixWorldInverse.copy(_identityMatrix);
          updateSourceCamera.matrixWorldNeedsUpdate = false;

          void (this as unknown as SparkRendererUpdateInternals).updateInternal({
            scene,
            camera: updateSourceCamera,
            autoUpdate: true,
          }).catch((error: unknown) => {
            console.error(
              'CameraRelativeSparkRenderer: Spark update failed',
              error,
            );
          });
        } finally {
          updateSourceCamera.matrixAutoUpdate = originalMatrixAutoUpdate;
          updateSourceCamera.matrixWorldAutoUpdate =
            originalMatrixWorldAutoUpdate;
          updateSourceCamera.matrix.copy(_originalCameraMatrix);
          updateSourceCamera.matrixWorld.copy(_originalCameraWorldMatrix);
          updateSourceCamera.matrixWorldInverse.copy(
            _originalCameraWorldInverseMatrix,
          );
          updateSourceCamera.matrixWorldNeedsUpdate =
            originalMatrixWorldNeedsUpdate;
        }

        // Keep Spark's stored view frame tied to the camera-local splats'
        // original world frame, even if later matrix updates touch the camera.
        if (this.current !== prevCurrent) {
          this.current.viewToWorld.copy(cameraWorldSnapshot);
        }

        if (this.display !== prevDisplay) {
          this.display.viewToWorld.copy(cameraWorldSnapshot);
        }
      }

      if (shouldHandleFrameState) {
        this.#hadRebasedLastFrame = hasRebased;
      }

      if (hasRebased) {
        _originalCameraWorldMatrix.copy(camera.matrixWorld);
        _originalCameraWorldInverseMatrix.copy(camera.matrixWorldInverse);
        _displayFrameInverseWorldMatrix.copy(this.display.viewToWorld).invert();

        _relativeRenderCameraMatrix
          .copy(_displayFrameInverseWorldMatrix)
          .multiply(camera.matrixWorld);

        camera.matrixWorld.copy(_relativeRenderCameraMatrix);
        camera.matrixWorldInverse
          .copy(_originalCameraWorldInverseMatrix)
          .multiply(this.display.viewToWorld);
        restoreRenderCamera = true;
      }

      super.onBeforeRender(renderer, scene, camera);
    } finally {
      if (restoreRenderCamera) {
        camera.matrixWorld.copy(_originalCameraWorldMatrix);
        camera.matrixWorldInverse.copy(_originalCameraWorldInverseMatrix);
      }
      this.#restoreCameraRelativeRoots();
    }
  }

  #rebaseCameraRelativeRoots(scene: Scene, camera: Camera): number {
    this.#rebasedRootsCount = 0;
    _cameraInverseWorldMatrix.copy(camera.matrixWorld).invert();

    this.#visitVisibleCameraRelativeRoots(scene, false, false);

    return this.#rebasedRootsCount;
  }

  #visitVisibleCameraRelativeRoots(
    node: Object3D,
    hasGaussianSplatAncestor: boolean,
    hasCameraRelativeAncestor: boolean,
  ) {
    if (!node.visible) {
      return;
    }

    const isSplatNode = isGaussianSplatNode(node);
    const isCameraRelativeNode =
      isSplatNode || isCameraRelativeEdit(node, hasGaussianSplatAncestor);

    // Carry ancestor state through traversal to avoid repeatedly walking
    // parent chains for every splat/edit node in the hot render path.
    if (isCameraRelativeNode && !hasCameraRelativeAncestor) {
      this.#rebaseCameraRelativeRoot(node);
    }

    const nextHasGaussianSplatAncestor =
      hasGaussianSplatAncestor || isSplatNode;
    const nextHasCameraRelativeAncestor =
      hasCameraRelativeAncestor || isCameraRelativeNode;
    const { children } = node;

    for (let i = 0, l = children.length; i < l; i++) {
      this.#visitVisibleCameraRelativeRoots(
        children[i],
        nextHasGaussianSplatAncestor,
        nextHasCameraRelativeAncestor,
      );
    }
  }

  #rebaseCameraRelativeRoot(node: Object3D) {
    const idx = this.#rebasedRootsCount++;
    const pool = this.#rebasedRootsPool;

    if (idx >= pool.length) {
      pool.push({
        target: node,
        originalMatrix: node.matrix.clone(),
        originalMatrixAutoUpdate: node.matrixAutoUpdate,
      });
    } else {
      const entry = pool[idx];
      entry.target = node;
      entry.originalMatrix.copy(node.matrix);
      entry.originalMatrixAutoUpdate = node.matrixAutoUpdate;
    }

    const parent = node.parent;
    if (!parent) {
      _rebasedLocalMatrix
        .copy(_cameraInverseWorldMatrix)
        .multiply(node.matrixWorld);
    } else {
      _rebasedLocalMatrix
        .copy(_parentInverseWorldMatrix.copy(parent.matrixWorld).invert())
        .multiply(_cameraInverseWorldMatrix)
        .multiply(node.matrixWorld);
    }

    node.matrixAutoUpdate = false;
    node.matrix.copy(_rebasedLocalMatrix);
    node.matrixWorldNeedsUpdate = true;
    node.updateMatrixWorld(true);
  }

  #restoreCameraRelativeRoots() {
    const pool = this.#rebasedRootsPool;
    for (let i = this.#rebasedRootsCount - 1; i >= 0; i--) {
      const { target, originalMatrix, originalMatrixAutoUpdate } = pool[i];
      if (!target) continue;
      target.matrix.copy(originalMatrix);
      target.matrixAutoUpdate = originalMatrixAutoUpdate;
      target.matrixWorldNeedsUpdate = true;
    }
    for (let i = 0; i < this.#rebasedRootsCount; i++) {
      pool[i].target?.updateMatrixWorld(true);
    }
    for (let i = this.#rebasedRootsCount; i < pool.length; i++) {
      pool[i].target = null;
    }
  }
}
