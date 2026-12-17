// A visor on either side of the inside headlining throws a short, oblique
// pool across the glazing shoe and the driver's inspection cover.
export interface LookoutLamp {
 readonly side:number;
 readonly mount:[number,number,number];
 readonly lens:[number,number,number];
 readonly aim:[number,number,number];
 readonly power:number;
 readonly color:[number,number,number];
}
export const lookoutLamps:readonly LookoutLamp[]=[-1,1].map((side):LookoutLamp=>({
 side,
 mount:[-2.72,1.131,side*1.042],
 lens:[-2.73,1.100,side*1.025],
 aim:[-3.73,.62,side*1.03],
 power:side<0?1.55:1.12,
 color:side<0?[1,.76,.48]:[.77,.89,1],
}));
export const mooredPose:{readonly position:readonly [number,number,number];readonly yaw:number;readonly scale:readonly [number,number,number]}={position:[17.8,3.1,8.4],yaw:-Math.PI/2,scale:[1.58,2.56,1.63]};
export function mooredPoint([x,y,z]:readonly [number,number,number]):[number,number,number]{
 const {position:[px,py,pz],scale:[sx,sy,sz],yaw}=mooredPose;
 const c=Math.cos(yaw),s=Math.sin(yaw);
 return [px+c*sx*x+s*sz*z,py+sy*y,pz-s*sx*x+c*sz*z];
}
