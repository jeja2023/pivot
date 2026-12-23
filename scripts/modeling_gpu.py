"""独立渲染进程专用。仅使用本次租约目录下由工作进程写入的固定文件。"""
import array
import hashlib
import json
import math
import runpy
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector

base = Path(__file__).resolve().parent
shared = runpy.run_path(str(base / "common.py"))
request = shared["request"]


def gpu():
    prefs = bpy.context.preferences.addons["cycles"].preferences
    for kind in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
        try:
            prefs.compute_device_type = kind
            devices = prefs.get_devices_for_type(kind)
        except (TypeError, RuntimeError):
            continue
        if not any(device.type == kind for device in devices):
            continue
        for device in devices:
            device.use = device.type == kind
        bpy.context.scene.cycles.device = "GPU"
        return kind
    return None


def probe():
    caps = shared["probe"]()
    if not caps["cycles"] or not hasattr(bpy.ops.import_scene, "gltf"):
        raise RuntimeError("缺少渲染或导入能力。")
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    kind = gpu()
    if not kind:
        return {"gpu": None}
    scene.render.resolution_x = scene.render.resolution_y = 32
    scene.render.resolution_percentage = 100
    scene.cycles.samples = 1
    scene.cycles.use_denoising = False
    bpy.ops.render.render()
    return {"gpu": kind, "exr": caps["exr"], "high": bpy.app.version >= (4, 2, 0),
            "movie": getattr(bpy.app.build_options, "codec_ffmpeg", False) and bpy.app.version >= (4, 2, 0)}


def transform(item, pos):
    rotation = Euler([math.radians(v) for v in item["rotation"]], "XYZ")
    return Matrix.Translation(pos) @ rotation.to_matrix().to_4x4() @ Matrix.Scale(item["scale"], 4)


def geometry(item):
    pos, indices = array.array("f"), array.array("I")
    with (base / (str(item["file"]) + ".mesh")).open("rb") as data:
        pos.fromfile(data, item["positions"])
        indices.fromfile(data, item["indices"])
    mesh = bpy.data.meshes.new("Pivot")
    mesh.from_pydata(list(zip(*[iter(pos)] * 3)), [], list(zip(*[iter(indices)] * 3)))
    mesh.materials.append(shared["make_material"](item))
    if item.get("smooth"):
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()
    return mesh


def proxy(item):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=str(base / (str(item["file"]) + ".glb")))
    bpy.context.view_layer.update()
    added = set(bpy.data.objects) - before
    meshes = sorted((obj for obj in added if obj.type == "MESH"), key=lambda obj: obj.name)
    if not meshes or any(obj.type not in ("MESH", "EMPTY") for obj in added):
        raise ValueError("代理包含不支持的对象。")
    if item["high"]:
        # 只追加已经烘焙的单一网格，忽略工程中的场景、对象、脚本、修改器和材质。
        source = base / (str(item["file"]) + ".blend")
        prior = set(bpy.data.libraries)
        with bpy.data.libraries.load(str(source), link=False) as (src, dest):
            if len(src.meshes) != 1:
                raise ValueError("高模需要单个静态网格。")
            dest.meshes = list(src.meshes)
        mesh = dest.meshes[0]
        # Blender 追加本地网格也会为源文件登记库记录。只允许本次映射的文件。
        external = any(Path(lib.filepath).resolve() != source for lib in set(bpy.data.libraries) - prior)
        if (not mesh or mesh.library or mesh.shape_keys or mesh.animation_data or external
                or len(mesh.vertices) > 3000000 or not mesh.polygons or not mesh.uv_layers):
            raise ValueError("高模包含外部依赖、动画或超限数据。")
        mesh.calc_loop_triangles()
        if len(mesh.loop_triangles) > 1000000:
            raise ValueError("高模超出单体预算。")
        mesh.materials.clear()
        mesh.polygons.foreach_set("material_index", [0] * len(mesh.polygons))
        material = meshes[0].active_material
        if material:
            mesh.materials.append(material)
        for obj in added:
            bpy.data.objects.remove(obj, do_unlink=True)
        return [mesh]
    result = []
    for obj in meshes:
        mesh = obj.data.copy()
        mesh.transform(obj.matrix_world, shape_keys=True)
        result.append(mesh)
    for obj in added:
        bpy.data.objects.remove(obj, do_unlink=True)
    return result


def performance(obj, item, t):
    shapes = obj.data.shape_keys
    if not shapes:
        return
    stress = max(0, math.sin(3.55*t + .55) + .25) if item.get("speaking") else 0
    jaw = (.55 - .45*math.cos(t*21))*stress
    pulse = abs((t + 1.46) % 3.45 - 1.725)
    values = {"Eyes_Closed_Max": max(0, min(1, (0.109-pulse)/.095)),
              "Eyes_Squint": .055 + .05*math.sin(t*2),
              "Jaw_Lower": jaw*.27, "aa_02": jaw*.53, "ow_08": max(0, math.sin(t*9.8))*.32*stress,
              "p_b_m_21": max(0, math.cos(t*21))*.2*stress, "f_v_18": max(0, math.sin(t*14))*.11*stress}
    values[item["emotion"].capitalize()] = .42 + .16*math.sin(t*1.7)
    for name, weight in values.items():
        if name in shapes.key_blocks:
            shapes.key_blocks[name].value = weight


def film_lights(scene, actors, indoor):
    if request.get("environment"):
        scene.world.use_nodes = True
        tree = scene.world.node_tree
        texture = tree.nodes.new("ShaderNodeTexEnvironment")
        texture.image = bpy.data.images.load(str(base / "environment.hdr"))
        background = next(n for n in tree.nodes if n.type == "BACKGROUND")
        background.inputs["Strength"].default_value = .28 if indoor else .64
        tree.links.new(texture.outputs["Color"], background.inputs["Color"])
    # 补光设在人物局部空间，适配缩放和朝向。材质只调整随包头部，不触碰用户代理。
    for item in actors:
        matrix = transform(item, item["locations"][0])
        target = matrix @ Vector((0, -.07, 1.62))
        for offset, power, size, tint in [((-1.15, -1.45, 2.5), 68, 1.7, (1, .86, .72)),
                                          ((1.45, -.8, 1.93), 26, 1.3, (.68, .81, 1)),
                                          ((1.1, .64, 2.46), 95, .9, (1, .78, .57))]:
            bpy.ops.object.light_add(type="AREA", location=matrix @ Vector(offset))
            lamp = bpy.context.object
            lamp.rotation_euler = (target-lamp.location).to_track_quat("-Z", "Y").to_euler()
            lamp.data.energy = power * item["scale"]**2
            lamp.data.size = size * item["scale"]
            lamp.data.color = tint
    if indoor:
        for x in [-3.4, 3.4]:
            bpy.ops.object.light_add(type="AREA", location=(x, 2, 4.8))
            lamp = bpy.context.object
            lamp.data.size = 4
            lamp.data.energy = 380
            lamp.data.color = (1, .77, .51) if indoor == "hall" else (.87, .93, 1)
    scene.cycles.max_bounces = 8
    scene.cycles.use_adaptive_sampling = True
    scene.render.use_persistent_data = True


def animate(scene, tour, performers, output):
    camera = scene.camera
    points = tour["points"]
    fps = tour["fps"]
    count = tour["seconds"] * fps
    scene.frame_start, scene.frame_end = 1, count
    scene.render.fps, scene.render.fps_base = fps, 1
    scene.render.filepath = str(output)
    scene.render.use_file_extension = False
    if hasattr(scene.render.image_settings, "media_type"):
        scene.render.image_settings.media_type = "VIDEO"
    scene.render.image_settings.file_format = "FFMPEG"
    codec = scene.render.ffmpeg
    codec.format, codec.codec = "MPEG4", "H264"
    codec.constant_rate_factor = "HIGH"
    codec.audio_codec, codec.gopsize = "NONE", fps
    codec.use_autosplit = False
    camera.data.dof.use_dof = bool(performers)
    camera.data.dof.aperture_fstop = 3.2
    scene.render.film_transparent = False

    def frame(view, *_):
        # 按帧位置插值，路径与浏览器采用相同的 Catmull-Rom 切线张力。
        f = (view.frame_current - 1) / (count - 1) * (len(points) - 1)
        i = min(len(points)-2, int(f))
        t = f-i

        def spline(key):
            a, b = Vector(points[i][key]), Vector(points[i+1][key])
            prev = Vector(points[i-1][key]) if i else 2*a-b
            after = Vector(points[i+2][key]) if i+2 < len(points) else 2*b-a
            return a + (b-a)*(3*t*t-2*t**3) + .42*((b-prev)*t*(1-t)**2 + (after-a)*t*t*(t-1))

        camera.location = spline("position")
        direction = spline("target") - camera.location
        camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        fov = points[i]["fov"] + (points[i+1]["fov"]-points[i]["fov"])*t*t*(3-2*t)
        camera.data.lens = camera.data.sensor_height / (2*math.tan(math.radians(fov)/2))
        camera.data.dof.focus_distance = max(.1, direction.length)
        for obj, item in performers:
            performance(obj, item, (view.frame_current-1)/fps)

    def progress(view, *_):
        (base / "frame.txt").write_text(str(view.frame_current), encoding="ascii")

    bpy.app.handlers.frame_change_pre.append(frame)
    bpy.app.handlers.render_write.append(progress)
    try:
        scene.frame_set(1)
        bpy.ops.render.render(animation=True)
    finally:
        bpy.app.handlers.frame_change_pre.remove(frame)
        bpy.app.handlers.render_write.remove(progress)


def render():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    models = []
    performers, actors = [], []
    indoor = None
    high_faces = 0
    for item in request["items"]:
        if item.get("emotion"):
            actors.append(item)
        if item.get("model") in ("hall", "atrium"):
            indoor = item["model"]
        meshes = proxy(item) if item["proxy"] else [geometry(item)]
        for mesh in meshes:
            if item.get("high"):
                high_faces += len(mesh.loop_triangles)
                if high_faces > 2000000:
                    raise ValueError("高模超出场景预算。")
            for location in item["locations"]:
                obj = bpy.data.objects.new("Pivot", mesh)
                bpy.context.scene.collection.objects.link(obj)
                obj.matrix_world = transform(item, location)
                if item.get("emotion") and mesh.shape_keys:
                    performers.append((obj, item))
                    performance(obj, item, 0)
                    for material in mesh.materials:
                        if not material or not material.name.startswith("VitSkin") or not material.node_tree:
                            continue
                        for node in material.node_tree.nodes:
                            if node.type == "BSDF_PRINCIPLED" and "Subsurface Weight" in node.inputs:
                                node.inputs["Subsurface Weight"].default_value = .23
                                node.inputs["Subsurface Scale"].default_value = .003
                models.append(obj)
    bpy.context.view_layer.update()
    output = base / ("output.mp4" if request.get("tour") else "output." + request["still"]["format"])
    shared["render_preview"](models, output)
    if not gpu():
        raise RuntimeError("渲染设备已离线。")
    if indoor or actors or request.get("tour") or request.get("environment"):
        film_lights(bpy.context.scene, actors, indoor)
    if request.get("tour"):
        animate(bpy.context.scene, request["tour"], performers, output)
    else:
        bpy.ops.render.render(write_still=True)
    with output.open("rb") as stream:
        return {"digest": hashlib.file_digest(stream, "sha256").hexdigest()}


if __name__ == "__main__":
    result = probe() if request["action"] == "probe" else render()
    (base / "result.json").write_text(json.dumps(result), encoding="utf-8")
