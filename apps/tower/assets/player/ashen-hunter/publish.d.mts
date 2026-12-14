import type {PackageId, PackOutputMap} from '@forgeax/engine/pack/source';
import type {MeshAsset} from '@forgeax/engine/types';
export const packageId: PackageId;
export function publish(): {
 assets: PackOutputMap;
 meshes: Record<string, {mesh: MeshAsset; sections: {mat:string; n:number; tri:number}[]}>;
 names: string[]; parents: number[];
 rest: {position:number[]; rotation:number[]; scale:number[]}[];
 inverse: number[][];
};
