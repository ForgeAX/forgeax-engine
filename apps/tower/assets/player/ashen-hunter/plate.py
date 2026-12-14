"""Compose the three orthographic renders at the same scale; the weapon is an independent same-scale study."""
from pathlib import Path
import sys,json,math
from PIL import Image, ImageFont, ImageDraw, ImageFilter
sdir=Path(sys.argv[1]); out=Path(sys.argv[2]); stats=json.loads((out/'model-stats.json').read_text())
W,H=3232,2016
fontdir=Path('/System/Library/Fonts/Supplemental')
def f(name,size,idx=0):
 names={'serif':fontdir/'Baskerville.ttc','italic':fontdir/'Baskerville.ttc','cn':Path('/System/Library/Fonts/STHeiti Light.ttc'),'cnb':Path('/System/Library/Fonts/STHeiti Medium.ttc'),'sans':fontdir/'Arial.ttf','mono':fontdir/'Andale Mono.ttf'}
 return ImageFont.truetype(str(names[name]),size,index=(1 if name=='italic' else idx))
ink='#262622';muted='#615f59';red='#773d41';rule='#a9a399';lite='#bfb8ac'
# Actual renders provide the entire model silhouette. The paper, rules, letters and foot-contact
# smudges are the only elements drawn in 2D.
bg=Image.new('RGB',(W,H),'#e2dfd8')
g=Image.new('RGB',(128,80));pp=g.load()
for y in range(80):
 for x in range(128):
  v=math.exp(-((x/128-.43)/.59)**2-((y/80-.45)/.54)**2); edge=(y/80)**3
  pp[x,y]=tuple(round(a+b*v-edge*2) for a,b in [(222,12),(219,12),(211,13)])
bg=g.resize((W,H),Image.Resampling.BICUBIC)
d=ImageDraw.Draw(bg)
def tracked(text,x,y,font,fill,spacing=3,align='left'):
 width=sum(d.textlength(c,font=font) for c in text)+(len(text)-1)*spacing
 if align=='right':x-=width
 if align=='center':x-=width/2
 for c in text:
  d.text((int(x),y),c,font=font,fill=fill,anchor='la');x+=d.textlength(c,font=font)+spacing
def text(x,y,t,font,col=ink,anc='la'):d.text((x,y),t,font=font,fill=col,anchor=anc)
def line(x1,y1,x2,y2,col=rule,w=1):d.line((x1,y1,x2,y2),fill=col,width=w)
# Header: book-plate serif, paired with the character's actual project name and Chinese title.
tracked('A S T R A L   C L O C K T O W E R',82,40,f('sans',17),red,1)
line(486,51,551,51,red,2)
tracked('CHARACTER ARCHIVE',571,40,f('sans',17),muted,3)
tracked('FORGEAX    /    MODEL STUDY   01',W-84,40,f('mono',18),muted,1,'right')
text(78,78,'The Ashen Hunter',f('serif',103))
en_width=d.textlength('The Ashen Hunter',font=f('serif',103))
xch=round(78+en_width+43);line(xch,111,xch,168,rule,2);text(xch+39,113,'灰烬猎人',f('cn',51))
text(W-82,129,'角色正交三视图',f('cn',33),ink,'ra')
tracked('ORTHOGRAPHIC TURNAROUND',W-82,173,f('sans',15),muted,3,'right')
line(82,202,W-82,202,'#8b877e',2)
# Main grid has a quiet separate weapon margin. All silhouettes share one physical scale and baseline.
swordSep=2692
line(swordSep,258,swordSep,1785,lite,1)
tracked('W  /  01',swordSep+41,260,f('mono',19),red,2)
tracked('DETACHED WEAPON',swordSep+41,293,f('sans',14),muted,2)
centers=[536,1386,2214,2932]; offsets=[(r,Image.open(sdir/(r+'-final.tga')).convert('RGBA')) for r in ['front','left','back','sword']]
top=182;base=round(top+810+.91*(1620/1.92))
def shadow(cx,rx,alpha):
 sh=Image.new('RGBA',(rx*4,52));p=sh.load()
 for y in range(52):
  for x in range(rx*4):
   dd=((x-rx*2)/rx)**2+((y-25)/4.2)**2;v=alpha*math.exp(-dd*1.1)
   if v>.6:p[x,y]=(62,53,50,round(v))
 bg.paste(sh,(cx-rx*2,base-25),sh)
for k,cx in enumerate(centers[:3]):
 if k in [0,2]:
  for sign in [-1,1]:shadow(cx+sign*119,72,72)
 else:shadow(cx-21,100,66)
for cx,(n,a) in zip(centers,offsets):bg.paste(a,(cx-a.width//2,top),a)
# Short registration and subtle ruler outside the subject, with just the real floor and height marks.
d=ImageDraw.Draw(bg)
for yy in [base,round(base-1.78*1620/1.92)]:
 line(82,yy,110,yy,'#928b7f',2)
text(82,base-29,'0',f('mono',15),muted)
text(82,round(base-1.78*1620/1.92)-28,'H',f('mono',16),muted)
for k,(cx,cn,en,n) in enumerate(zip(centers,['正面','左侧面','背面','独立大剑'],['FRONT ELEVATION','LEFT PROFILE','REAR ELEVATION','GREATSWORD'],['01','02','03','W'])):
 line(cx-96,1810,cx-43,1810,lite);line(cx+43,1810,cx+96,1810,lite)
 text(cx,1799,n,f('mono',18),red,'ma');text(cx,1832,cn,f('cn',34),ink,'ma')
 tracked(en,cx,1884,f('sans',15),muted,2.5,'center')
line(82,1941,W-82,1941,'#8b877e',2)
tracked('MODEL   /   A-POSE',82,1967,f('mono',18),red,1.4)
text(500,1963,'角色  {:,}     +     大剑  {:,}'.format(stats['characterTriangles'],stats['triangles']['Greatsword']),f('cn',23),muted)
text(1537,1963,'总计  {:,}  三角面'.format(stats['totalTriangles']),f('cnb',23),ink)
tracked('L / H   0.90',W-82,1967,f('mono',18),muted,1.6,'right')
bg.save(out/'Ashen_Hunter_Three_Views.png',optimize=True)
thumb=bg.copy();thumb.thumbnail((1560,980));thumb.save(sdir/'plate-review.jpg',quality=95)
