"""Convert the restricted local UE export. No network, approximation or image codec."""
from argparse import ArgumentParser
from hashlib import sha256
import json
from pathlib import Path
import re

PACKAGE = Path(__file__).resolve().parent.parent
ASSETS = PACKAGE / 'assets'
PIXELS = ASSETS / 'textures'
# Stable identities, preserved independently from a particular texture export.
OUTPUTS = {
    'T_CloudPattern': ('pattern', 'layout-pattern'),
    'T_CloudMask': ('mask', 'layout-mask'),
    'T_Profile_08': ('profile', 'height-profile'),
    'VT_PerlinWorley_Balanced': ('noise', 'body-noise'),
    'VT_PerlinWorley_Comp': ('noiseCompressed', 'body-noise-compressed'),
    'VT_Lightning': ('lightning', 'lightning'),
    'DefaultVolumeTexture': ('defaultVolume', 'default-volume'),
    'Black_1x1_EXR_Texture': ('black', 'black'),
    'FastBlueNoise_scalar_128x128x64': ('blueNoise', 'blue-noise'),
    'FastBlueNoise_scalar_128x128x8': ('blueNoiseMobile', 'blue-noise-mobile'),
}
SOURCE = 'VT_PerlinWorley_Balanced_Source'
FORMATS = {
    'PF_G8': ('r8unorm', 1, 1),
    'PF_FloatRGBA': ('rgba16float', 8, 1),
    'PF_B8G8R8A8': ('rgba8unorm', 4, 1),
    'PF_DXT5': ('bc3-rgba-unorm', 16, 4),
}

def digest(data):
    return sha256(data).hexdigest()

def check(valid, what):
    if not valid:
        raise ValueError(what)

def read_mip(root, mip):
    path = root / mip['file']
    check(path.resolve().parent == root.resolve(), path)
    data = path.read_bytes()
    check(len(data) == mip['bytes'], path)
    return data

def package_asset(path, engine, game):
    name = path.split('.')[0]
    root, rest = name.lstrip('/').split('/', 1)
    base = {'Engine':engine / 'Engine', 'Game':game}[root]
    return base / 'Content' / (rest+'.uasset')

def convert(data, pixel_format, srgb):
    if pixel_format == 'PF_B8G8R8A8':
        # Keep encoded channel values. The GPU performs the sRGB transfer before filtering.
        rgba = bytearray(data)
        rgba[0::4], rgba[2::4] = data[2::4], data[0::4]
        return rgba
    if pixel_format == 'PF_G8' and srgb:
        # WebGPU has no r8unorm-srgb format. Preserve all codes and mip boundaries.
        rgba = bytearray(len(data)*4)
        for channel in range(3):
            rgba[channel::4] = data
        rgba[3::4] = bytes([255])*len(data)
        return rgba
    return data

def textures(export, material, provenance):
    outputs = {}
    source_digests = {}
    for path, descriptor in material['textures'].items():
        name = path.split('.')[-1]
        ref, key = OUTPUTS[name]
        check(len(descriptor['sourceMips']) == 1, 'unexpected source mip count')
        source = read_mip(export, descriptor['sourceMips'][0])
        source_digests[name] = digest(source)
        fmt = descriptor['platformFormat']
        srgb = descriptor['srgb']
        gpu, stride, block = FORMATS[fmt]
        if srgb:
            check(fmt in ('PF_B8G8R8A8', 'PF_G8'), 'unexpected sRGB format')
            gpu = 'rgba8unorm-srgb'
        levels = descriptor['platformMips']
        level0 = levels[0]
        size = [level0[f] for f in ('width','height','depth')]
        raw = bytearray()
        for i, level in enumerate(levels):
            w,h,d = [max(v >> i, 1) for v in size]
            check([w,h,d] == [level[f] for f in ('width','height','depth')], name)
            data = read_mip(export, level)
            check(len(data) == ((w+block-1)//block)*((h+block-1)//block)*stride*d, level['file'])
            raw.extend(data)
        pixels = convert(raw, fmt, srgb)
        provenance['textures'][name] = {
            'sourceFormat':descriptor['format'], 'sourceSize':[descriptor[k] for k in ('width','height','slices')],
            'sourceSHA256': digest(source), 'platformFormat': fmt, 'platformSHA256':digest(raw),
            'mipGeneration':descriptor['MipGenSettings'], 'colorSpace':'srgb' if srgb else 'linear',
            'platformSize':size, 'levels':len(levels), 'packedSHA256':digest(pixels), 'bytes':len(pixels),
        }
        outputs[name] = (ref, key, gpu, size, len(levels), pixels)
        if name == 'VT_PerlinWorley_Balanced':
            check(descriptor['format']=='TSF_RGBA16F' and len(source)==128**3*8, name)
            outputs[SOURCE] = ('noiseSource', 'body-noise-source', 'rgba16float', size, 1, source)
    check(len(outputs) == len(OUTPUTS) + 1, 'incomplete texture closure')
    check(source_digests['VT_PerlinWorley_Balanced']==source_digests['VT_PerlinWorley_Comp'],
          'the two volume variants must share the same lossless source')
    return outputs

def write_textures(outputs):
    imports = ["import type { TextureAsset } from '@forgeax/engine/types';"]
    declarations = []
    keys = []
    for name,(ref,key,fmt,size,count,data) in outputs.items():
        (PIXELS / (name + '.raw')).write_bytes(data)
        imports.append(f"import {ref} from './textures/{name}.raw?bytes';")
        keys.append(f"  {ref}: 'texture/{key}',")
        kind = '3d' if size[2]>1 else '2d'
        space = 'srgb' if fmt.endswith('-srgb') else 'linear'
        mips = "{ kind: 'none' }" if count==1 else f"{{ kind: 'packed', levelCount: {count} }}"
        extent = f"width: {size[0]}, height: {size[1]}" + (f", depth: {size[2]}" if kind=='3d' else '')
        declarations.extend([
            f"  [textureKeys.{ref}]: {{",
            f"    kind: 'texture', format: '{fmt}', colorSpace: '{space}', data: {ref},",
            f"    shape: {{ viewDimension: '{kind}', extent: {{ {extent} }} }},",
            f"    mips: {mips},",
            "  },",
        ])
    (ASSETS / 'texture-keys.ts').write_text('\n'.join([
        '// Generated by scripts/import-ue.py. Safe to import without pixel data.',
        'export const textureKeys = {', *keys, '} as const;', '']))
    (ASSETS / 'texture-definitions.ts').write_text('\n'.join([
        '// Generated by scripts/import-ue.py. See ATTRIBUTION.md.',
        *imports, "import { textureKeys } from './texture-keys.ts';", '',
        'export const textures = {', *declarations,
        '} satisfies Readonly<Record<string, TextureAsset>>;', '']))

def parameters(material):
    nodes = material['graphs'][material['master']]['nodes']
    check(len(nodes)==280 and len(material['graphs'])==6,'re-audit the master graph')
    channels = {}
    for node in nodes:
        if node['class'] != 'MaterialExpressionVectorParameter':
            continue
        prop = node['properties']
        overrides = dict(re.findall(r'([RGBA])=NSLOCTEXT\("", "[A-Z0-9]+", "([^"]+)"\)', prop['ChannelNames']))
        channels[prop['ParameterName']] = [overrides.get(c,c) for c in 'RGBA']
    rows = material['parameters'][material['master']]
    check(len(rows)==29,'re-audit shader parameters')
    lines = ['// Generated by scripts/import-ue.py from the licensed master. See ATTRIBUTION.md.',
             "import type { CloudParameter } from '@forgeax/engine/render/authoring';",
             "import { ueCloudRefs } from './identity.ts';", '',
             'export const ueCloudParameters = {']
    for row in rows:
        name = row['name']
        kind = 'static' if row['type']=='switch' else row['type']
        value = json.dumps(row['value'])
        options = []
        if kind=='texture':
            texture = row['value'].split('.')[-1]
            value = f"ueCloudRefs.{OUTPUTS[texture][0]}.$asset"
            dimension = '3d' if material['textures'][row['value']]['class']=='VolumeTexture' else '2d'
            options.append(f"dimension: '{dimension}'")
        if kind=='scalar':
            unit = {'Layout_CloudGlobalScale':'km','Cloud_GlobalDensity':'m^-1'}.get(name,'unitless')
            options.extend([f"unit: '{unit}'", f"slider: [{row['sliderMin']}, {row['sliderMax']}]"])
        if kind=='vector':
            options.append(f"channels: {json.dumps(channels[name])}")
        if name.startswith('Noise3_'):
            options.append("enabledBy: 'UseNoise3'")
        if name.startswith('Storm_'):
            options.append("enabledBy: 'StormClouds'")
        lines.extend([f"  {name}: {{",f"    kind: '{kind}', default: {value},",
                      f"    group: '{row['group']}', sort: {row['sort']},",
                      f"    description: {json.dumps(row['description'].strip(),ensure_ascii=False)},"])
        if options:
            lines.append("    "+', '.join(options)+',')
        lines.append('  },')
    lines.append('} as const satisfies Readonly<Record<string, CloudParameter>>;')
    for path, overrides in material['parameters'].items():
        if path == material['master']:
            continue
        instance = 'ueCloudCompressed' if path.startswith('/Game/') else 'ueCloudBalanced'
        lines.extend(['', f"export const {instance} = {{"])
        for row in overrides:
            if not row['override']:
                continue
            check(row['type']=='texture','new instance override')
            ref = OUTPUTS[row['value'].split('.')[-1]][0]
            lines.append(f"  {row['name']}: ueCloudRefs.{ref}.$asset,")
        lines.append('} as const;')
    (ASSETS / 'parameters.ts').write_text('\n'.join(lines)+'\n')

def weather(game):
    path = game / 'Source/CloudDemo/CloudDemoPlayerController'
    header = path.with_suffix('.h').read_text().split('struct FCloudShapeKeyframe')[1].split('};')[0]
    code = path.with_suffix('.cpp').read_text()
    timeline = code.split('void ACloudDemoPlayerController::InitTimeKeyframes()')[1]
    apply = code.split('void ACloudDemoPlayerController::ApplyCloudShapeToMaterials(')[1].split('ApplyToMID(BaselineCloudMID)')[0]
    fields = re.findall(r'Set(?:Vector|Scalar)ParameterValue\(TEXT\("(\w+)"\), Shape\.(\w+)\)',apply)
    check(len(fields)==13,'re-audit time controller fields')
    defaults = dict(re.findall(r'(?:float|FLinearColor) (\w+) = ([^;]+);',header))
    lines = ['// Generated from InitTimeKeyframes and ApplyCloudShapeToMaterials. See ATTRIBUTION.md.',
             'export const ueCloudWeather = [']
    for block in re.findall(r'FCloudShapeKeyframe K;(.+?)TimeKeyframes.Add\(K\);',timeline,re.S):
        values = {**defaults, **dict(re.findall(r'K\.(\w+) = ([^;]+);',block))}
        lines.append(f"  {{ hour: {values['Hour'].rstrip('f')}, values: {{")
        for name,field in fields:
            value = values[field].replace('FLinearColor(', '[').replace(')',']').replace('f','')
            json.loads(value)
            lines.append(f'    {name}: {value},')
        lines.append('  } },')
    check(len(lines)==2+15*5,'expected five material keyframes')
    (ASSETS / 'weather.ts').write_text('\n'.join([*lines,'] as const;','']))

def main():
    parser=ArgumentParser(description=__doc__)
    parser.add_argument('export',type=Path)
    parser.add_argument('engine',type=Path)
    parser.add_argument('game',type=Path)
    args=parser.parse_args()
    raw=(args.export/'material.json').read_bytes()
    material=json.loads(raw)
    check(material['engine']=='5.10.0-0+UE5' and material['domain']=='MD_Volume','wrong material export')
    check(material['blendMode']=='BLEND_Additive' and material['newHlslGenerator'] is False,'review shading changes')
    provenance={'engine':material['engine'],'materialSHA256':digest(raw),'assets':{},'textures':{}}
    for path in [*material['graphs'],*material['parents'],*material['textures']]:
        original=package_asset(path,args.engine,args.game)
        provenance['assets'][path]=digest(original.read_bytes())
    outputs=textures(args.export,material,provenance)
    parameters(material)
    weather(args.game)
    write_textures(outputs)
    (PACKAGE/'provenance.json').write_text(json.dumps(provenance,indent=2)+'\n')

if __name__=='__main__':
    main()
