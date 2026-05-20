import { SparkRenderer, SplatMesh } from '@sparkjsdev/spark';
import { Group, Object3D } from 'three';
import { TilesRenderer, Tile } from '3d-tiles-renderer';

type TileWithEngineData = Tile & {
    engineData: Record<string, any>;
};
type GaussianSplatPluginHost = {
    sparkRenderer: SparkRenderer;
};
type GaussianSplatSceneGroup = Group & {
    userData: {
        gaussianSplatScene: true;
        gaussianSplatExtraBytes?: number;
        gaussianSplatMeshes?: SplatMesh[];
    };
};
declare function isGaussianSplat(object: Object3D | undefined | null): object is SplatMesh;
declare function isGaussianSplatScene(scene: Object3D | undefined | null): scene is GaussianSplatSceneGroup;
declare class GaussianSplatPlugin {
    #private;
    name: string;
    priority: number;
    tiles: TilesRenderer | null;
    constructor(host: GaussianSplatPluginHost);
    init(tiles: TilesRenderer): void;
    dispose(): void;
    disposeTile(tile: TileWithEngineData): void;
    parseTile(buffer: ArrayBuffer, tile: TileWithEngineData, extension: string, uri: string, abortSignal: AbortSignal): Promise<GaussianSplatSceneGroup | null> | null;
    calculateBytesUsed(_tile: TileWithEngineData, scene?: Group): any;
}

export { GaussianSplatPlugin, isGaussianSplat, isGaussianSplatScene };
