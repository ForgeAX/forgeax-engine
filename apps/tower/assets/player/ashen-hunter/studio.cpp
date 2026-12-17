// Small deterministic studio for the delivered GLB streams. Orthographic primary rays,
// three soft boxes, GGX highlights, rough studio reflections, textured tangent normals,
// local ray-traced occlusion and per-sample visibility. No reference images are read.
#include <algorithm>
#include <array>
#include <atomic>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstdint>
#include <fstream>
#include <iostream>
#include <numeric>
#include <thread>
#include <vector>
using namespace std;
constexpr float pi=3.14159265359f;
struct V{float x=0,y=0,z=0;float get(int i)const{return i==0?x:i==1?y:z;} V operator+(V b)const{return {x+b.x,y+b.y,z+b.z};}V operator-(V b)const{return {x-b.x,y-b.y,z-b.z};} V operator*(float a)const{return {x*a,y*a,z*a};}V operator*(V b)const{return {x*b.x,y*b.y,z*b.z};} V operator/(float a)const{return *this*(1/a);} V& operator+=(V b){*this=*this+b;return *this;}};
V lo(V a,V b){return {min(a.x,b.x),min(a.y,b.y),min(a.z,b.z)};}V hi(V a,V b){return {max(a.x,b.x),max(a.y,b.y),max(a.z,b.z)};}float dot(V a,V b){return a.x*b.x+a.y*b.y+a.z*b.z;}V cross(V a,V b){return {a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x};} V unit(V a){return a/max(sqrtf(dot(a,a)),1e-18f);}V mixv(V a,V b,float t){return a*(1-t)+b*t;}float C(float v,float a=0,float b=1){return min(b,max(a,v));}
struct Vertex{V p,n,t;float sign,u,v;V color;float a;};static_assert(sizeof(Vertex)==64);
struct Material{V albedo;float metal,rough,nscale;int base,normal,orm;};static_assert(sizeof(Material)==36);
struct Texture{int w,h;bool mask=false;vector<uint8_t> px;float alpha(float u,float v)const{int x=std::min(w-1,(int)((u-floorf(u))*w)),y=std::min(h-1,(int)((v-floorf(v))*h));return px[4*(y*w+x)+3]*(1.f/255);}V sample(float u,float v)const{float x=(u-floorf(u))*w-.5f,y=(v-floorf(v))*h-.5f;int i=(int)floorf(x),j=(int)floorf(y);float a=x-i,b=y-j;auto f=[&](int i0,int j0){int k=4*(((j0+h)%h)*w+(i0+w)%w);return V{px[k]/255.f,px[k+1]/255.f,px[k+2]/255.f};};return mixv(mixv(f(i,j),f(i+1,j),a),mixv(f(i,j+1),f(i+1,j+1),a),b);}};
struct Tri{V p,e,f,mid,low,high;uint32_t a,b,c,m;};
struct Node{V l,h;int s,n,left,right;};
vector<Vertex> vertices;vector<Material> mats;vector<Texture> tex;vector<Tri> tris;vector<int> ids;vector<Node> tree;
template<class A>void readvec(ifstream& f,vector<A>& a,int n){a.resize(n);f.read((char*)a.data(),n*sizeof(A));}
void readscene(const char* file){ifstream f(file,ios::binary);uint32_t q[4];f.read((char*)q,16);vector<uint32_t> ind,mi;readvec(f,vertices,q[0]);readvec(f,ind,q[1]*3);readvec(f,mi,q[1]);readvec(f,mats,q[2]);for(unsigned i=0;i<q[3];i++){Texture t;f.read((char*)&t.w,4);f.read((char*)&t.h,4);readvec(f,t.px,t.w*t.h*4);for(int k=3;k<(int)t.px.size();k+=4)if(t.px[k]<128){t.mask=true;break;}tex.push_back(std::move(t));}if(!f)throw runtime_error("incomplete scene");
for(unsigned i=0;i<q[1];i++){auto ia=ind[i*3],ib=ind[i*3+1],ic=ind[i*3+2];V a=vertices[ia].p,b=vertices[ib].p,c=vertices[ic].p;tris.push_back({a,b-a,c-a,(a+b+c)/3,lo(a,lo(b,c)),hi(a,hi(b,c)),ia,ib,ic,mi[i]});}ids.resize(tris.size());iota(ids.begin(),ids.end(),0);}
int build(int s,int n){int id=tree.size();tree.emplace_back();V l{1e8,1e8,1e8},h{-1e8,-1e8,-1e8},a=l,b=h;for(int i=s;i<s+n;i++){auto& t=tris[ids[i]];l=lo(l,t.low);h=hi(h,t.high);a=lo(a,t.mid);b=hi(b,t.mid);}tree[id]={l,h,s,n,-1,-1};if(n<=7)return id;V d=b-a;int ax=d.y>d.x?1:0;if(d.z>d.get(ax))ax=2;int k=n/2;nth_element(ids.begin()+s,ids.begin()+s+k,ids.begin()+s+n,[&](int i,int j){return tris[i].mid.get(ax)<tris[j].mid.get(ax);});int left=build(s,k),right=build(s+k,n-k);tree[id].n=0;tree[id].left=left;tree[id].right=right;return id;}
struct Ray{V o,d,inv;Ray(V p,V v):o(p),d(v),inv({1.f/(v.x==0?1e-22f:v.x),1.f/(v.y==0?1e-22f:v.y),1.f/(v.z==0?1e-22f:v.z)}){}};
bool box(const Ray&r,const Node&n,float limit){auto a=(n.l-r.o)*r.inv,b=(n.h-r.o)*r.inv;float l=max(max(min(a.x,b.x),min(a.y,b.y)),max(min(a.z,b.z),0.f)),h=min(min(max(a.x,b.x),max(a.y,b.y)),min(max(a.z,b.z),limit));return l<=h+1e-7f;}
struct Hit{float dist,u,v;int id=-1;};
Hit query(const Ray&r,float limit,bool any=false){Hit h{limit,0,0,-1};int stk[96],top=0;stk[top++]=0;while(top){auto& n=tree[stk[--top]];if(!box(r,n,h.dist))continue;if(!n.n){stk[top++]=n.right;stk[top++]=n.left;continue;}for(int j=n.s;j<n.s+n.n;j++){int id=ids[j];auto&t=tris[id];V p=cross(r.d,t.f);float e=dot(t.e,p);if(fabs(e)<1e-12f)continue;float inv=1/e;V s=r.o-t.p;float u=dot(s,p)*inv;if(u<0||u>1)continue;V q=cross(s,t.e);float v=dot(r.d,q)*inv;if(v<0||u+v>1)continue;float dst=dot(t.f,q)*inv;if(dst<.00006f||dst>=h.dist)continue;const auto& map=tex[mats[t.m].base];if(map.mask){float w=1-u-v;const auto&A=vertices[t.a];const auto&B=vertices[t.b];const auto&C=vertices[t.c];if(map.alpha(A.u*w+B.u*u+C.u*v,A.v*w+B.v*u+C.v*v)<.5f)continue;}h={dst,u,v,id};if(any)return h;}}return h;}
uint32_t scramble(uint32_t n){n^=n>>16;n*=0x7feb352d;n^=n>>15;n*=0x846ca68b;return n^(n>>16);}float rr(uint32_t& a){a=scramble(a+0x9e3779b9);return (a>>8)*(1.f/16777216);}
float lin(float a){return a<=.04045?a/12.92:powf((a+.055f)/1.055f,2.4f);}float srgb(float a){a=max(0.f,a);a=a/(.96f+.27f*a);return C(a<=.0031308f?a*12.92f:1.055f*powf(a,1/2.4f)-.055f);}
V D,U,Y={0,1,0},key,fillLight,rim;
V hemi(V n,float u,float v){float r=sqrtf(u),a=2*pi*v;V ta=unit(cross(fabs(n.y)<.88f?Y:V{1,0,0},n));return unit(ta*(r*cosf(a))+cross(n,ta)*(r*sinf(a))+n*sqrtf(1-u));}
V jitter(V n,float r,uint32_t& seed){V t=unit(cross(fabs(n.y)<.91f?Y:U,n));float a=rr(seed)*pi*2,b=sqrtf(rr(seed))*r;return unit(n+t*(cosf(a)*b)+cross(n,t)*(sinf(a)*b));}
V env(V ref,float rough){float side=dot(ref,U),y=ref.y,z=dot(ref,D);auto soft=[&](float c,V n,float f){return c*expf(-(1-C(dot(ref,n),-1,1))*f/(.4f+rough*rough*2.1f));};V sky={.54f,.57f,.61f};float band=.17f+.41f*max(0.f,y)+.08f*max(0.f,z);V e=sky*band;float k=soft(2.3f,key,2.8f),f=soft(1.9f,fillLight,4.2f),r=soft(2.55f,rim,6.2f);e+=V{1.03,.95,.84}*k;e+=V{.83,.90,1.04}*f;e+=V{1,.94,.82}*r;e+=V{.54,.47,.39}*(.15f*max(0.f,-y));return e;}
V shade(const Ray&r,const Hit&h,uint32_t&seed,int quality){
 auto&t=tris[h.id];auto&a=vertices[t.a];auto&b=vertices[t.b];auto&c=vertices[t.c];auto&m=mats[t.m];float aw=1-h.u-h.v;
 auto B=[&](V x,V y,V z){return x*aw+y*h.u+z*h.v;};auto F=[&](float x,float y,float z){return aw*x+h.u*y+h.v*z;};V pos=r.o+r.d*h.dist,view=r.d*(-1),gn=unit(cross(t.e,t.f)),n=unit(B(a.n,b.n,c.n)),ta=unit(B(a.t,b.t,c.t));if(dot(n,view)<0)n=n*(-1);if(dot(gn,view)<0)gn=gn*(-1);ta=unit(ta-n*dot(ta,n));V bt=cross(n,ta)*(F(a.sign,b.sign,c.sign)>=0?1:-1);
 float u=F(a.u,b.u,c.u),v=F(a.v,b.v,c.v);V base=tex[m.base].sample(u,v),orm=tex[m.orm].sample(u,v),nm=tex[m.normal].sample(u,v)*2-V{1,1,1};n=unit(n*nm.z+(ta*nm.x+bt*nm.y)*m.nscale);if(dot(n,view)<.005)n=unit(n+view*(.005f-dot(n,view)));
 V alb=V{lin(base.x),lin(base.y),lin(base.z)}*m.albedo*B(a.color,b.color,c.color);
 float met=C(m.metal*orm.z),rough=C(m.rough*orm.y,.10f,1),nv=C(dot(n,view),.008f,1);
 V origin=pos+gn*.00037f+n*.00018f;
 int count=quality>2?7:5;float occ=0;float phi=rr(seed);
 for(int i=0;i<count;i++){float f=(i+rr(seed))/count;V ray=hemi(n,f,fmodf(phi+.618034f*i+rr(seed)*.10f,1.f));auto oc=query(Ray(origin,ray),.15f);if(oc.id>=0)occ+=powf(1.f-oc.dist/.15f,1.55f);}
 float ao=C((1-.68f*occ/count)*orm.x,.24f,1);V f0=mixv({.035f,.035f,.035f},alb,met);V refl=unit(n*(2*dot(n,view))-view);V indirectSpec=env(refl,rough)*f0*(.34f+.33f*ao);float sch=powf(1-nv,5);indirectSpec+=env(refl,rough)*(.042f*sch*(1-rough));
 V res=alb*(1-met)*(.39f+.22f*max(0.f,n.y)+.06f*max(0.f,dot(n,D)))*ao+indirectSpec*(.44f+.56f*ao);
 const V dirs[3]={key,fillLight,rim},cols[3]={{1.84f,1.73f,1.54f},{.59f,.70f,.89f},{1.85f,1.65f,1.41f}};float radii[3]={.24f,.33f,.17f};
 for(int l=0;l<3;l++){V L=jitter(dirs[l],radii[l],seed);float nl=max(0.f,dot(n,L));if(nl<=0)continue;bool blocked=query(Ray(origin,L),2.4f,true).id>=0;if(blocked)continue;
 V hv=unit(view+L);float nh=max(0.f,dot(n,hv)),vh=max(0.f,dot(view,hv)),ar=max(.12f,rough*rough),a2=ar*ar;float den=nh*nh*(a2-1)+1,dis=a2/(pi*den*den);float k=(rough+1)*(rough+1)*.125f,geom=(nl/(nl*(1-k)+k))*(nv/(nv*(1-k)+k));V fres=f0+(V{1,1,1}-f0)*powf(1-vh,5);V spec=fres*(min(4.5f,dis*geom/(4*max(.012f,nl*nv))));V diff=alb*(1-met)*.70f;res+=(diff+spec*.78f)*cols[l]*(nl*(.75f+.25f*ao));}
 return res;}
int main(int ac,char**av){if(ac!=10){cerr<<"studio input.scene out.tga width height frameHeight centerX centerY yawDegrees samples\n";return 1;}readscene(av[1]);build(0,ids.size());int W=atoi(av[3]),H=atoi(av[4]),ss=atoi(av[9]);float h=atof(av[5]),cx=atof(av[6]),cy=atof(av[7]),ang=atof(av[8])*pi/180;D={sinf(ang),0,cosf(ang)};U={cosf(ang),0,-sinf(ang)};key=unit(D*.83f-U*.75f+Y*1.09f);fillLight=unit(D*.68f+U*1.12f+Y*.31f);rim=unit(D*(-.8f)+U*.47f+Y*.93f);vector<uint8_t> image(4*W*H);atomic<int> line{0};vector<thread> threads;int nt=min(12u,max(2u,thread::hardware_concurrency()));for(int th=0;th<nt;th++)threads.emplace_back([&]{for(int j;(j=line.fetch_add(1))<H;){for(int i=0;i<W;i++){V total{};int covered=0;uint32_t seed=scramble((i+j*W)*877u+131u);for(int si=0;si<ss;si++){float x=(i+(ss==1?.5f:(si+rr(seed))/ss)-W*.5f)*h/H+cx,y=(H*.5f-j-(ss==1?.5f:fmodf(si*.618034f+.11f+rr(seed)/ss,1.f)))*h/H+cy;Ray r(U*x+Y*y+D*3.5f,D*(-1));Hit hit=query(r,8);if(hit.id<0)continue;covered++;total+=shade(r,hit,seed,ss);}if(covered){total=total/(float)covered;int k=4*(j*W+i);image[k+2]=lroundf(srgb(total.x)*255);image[k+1]=lroundf(srgb(total.y)*255);image[k]=lroundf(srgb(total.z)*255);image[k+3]=lroundf(255.f*covered/ss);}}}});for(auto&t:threads)t.join();uint8_t hdr[18]={};hdr[2]=2;hdr[12]=W&255;hdr[13]=W>>8;hdr[14]=H&255;hdr[15]=H>>8;hdr[16]=32;hdr[17]=0x28;ofstream f(av[2],ios::binary);f.write((char*)hdr,18);f.write((char*)image.data(),image.size());}
