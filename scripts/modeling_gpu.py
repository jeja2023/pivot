"""独立渲染进程专用。仅使用本次租约目录下由工作进程写入的固定文件。"""
import array
import hashlib
import json
import math
import runpy
import struct
from pathlib import Path

import bpy
from mathutils import Euler, Matrix, Vector, kdtree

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
    material = shared["make_material"](item)
    mesh.materials.append(material)
    if item.get("surface"):
        coordinates = array.array("f")
        with (base / (str(item["file"]) + ".mesh")).open("rb") as data:
            data.seek(4 * (item["positions"] + item["indices"]))
            coordinates.fromfile(data, 2 * len(mesh.vertices))
        layer = mesh.uv_layers.new(name="UVMap")
        for loop in mesh.loops:
            offset = loop.vertex_index * 2
            layer.data[loop.index].uv = (coordinates[offset], 1 - coordinates[offset+1])
        surface_maps(material, item)
    if item.get("smooth"):
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()
    return mesh


def surface_maps(material, item):
    tree = material.node_tree
    shader = next(n for n in tree.nodes if n.type == "BSDF_PRINCIPLED")
    for key in ("map", "normalMap", "roughnessMap"):
        image = tree.nodes.new("ShaderNodeTexImage")
        image.image = bpy.data.images.load(str(base / (item["surface"] + "-" + key + ".png")), check_existing=True)
        if key != "map":
            image.image.colorspace_settings.name = "Non-Color"
        if key == "normalMap":
            normal = tree.nodes.new("ShaderNodeNormalMap")
            tree.links.new(image.outputs["Color"], normal.inputs["Color"])
            tree.links.new(normal.outputs[0], shader.inputs["Normal"])
        elif key == "roughnessMap":
            split = tree.nodes.new("ShaderNodeSeparateColor")
            tree.links.new(image.outputs["Color"], split.inputs[0])
            mul = tree.nodes.new("ShaderNodeMath")
            mul.operation = "MULTIPLY"
            mul.inputs[1].default_value = item["roughness"]
            tree.links.new(split.outputs[1], mul.inputs[0])
            tree.links.new(mul.outputs[0], shader.inputs["Roughness"])
        else:
            tint = tree.nodes.new("ShaderNodeMixRGB")
            tint.blend_type = "MULTIPLY"
            tint.inputs[0].default_value = 1
            tint.inputs[1].default_value = (*item["color"], 1)
            tree.links.new(image.outputs["Color"], tint.inputs[2])
            tree.links.new(tint.outputs[0], shader.inputs["Base Color"])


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
        mesh["part"] = obj.name
        mesh["origin"] = list(obj.matrix_world.translation)
        mesh.transform(obj.matrix_world, shape_keys=True)
        result.append(mesh)
    for obj in added:
        bpy.data.objects.remove(obj, do_unlink=True)
    return result


# 角色和摄影机共用浏览器生成的逐帧数据。骨骼以对象局部空间绑定，角色整体变换只应用一次。
axis = Matrix.Rotation(math.pi/2, 4, 'X')


def basis(angles):
    return axis @ Euler(angles, 'ZYX').to_matrix().to_4x4() @ axis.inverted()


def skeleton(item, body):
    rig = bpy.data.objects.new("PivotRig", bpy.data.armatures.new("PivotRig"))
    bpy.context.scene.collection.objects.link(rig)
    rig.matrix_world = transform(item, item["locations"][0])
    bpy.context.view_layer.objects.active = rig
    bpy.ops.object.mode_set(mode="EDIT")
    joints = request["joints"]
    try:
        for name, parent, x, y, z in joints:
            bone = rig.data.edit_bones.new(name)
            bone.head = (x, -z, y)
            bone.tail = (x, .08-z, y)
            if parent >= 0:
                bone.parent = rig.data.edit_bones[joints[parent][0]]
    finally:
        bpy.ops.object.mode_set(mode="OBJECT")
    groups = [body.vertex_groups.new(name=j[0]) for j in joints]
    raw = (base / (str(item["file"]) + ".skin")).read_bytes()
    rows = list(struct.iter_unpack("<11f", raw))
    index = kdtree.KDTree(len(rows))
    for i, row in enumerate(rows):
        index.insert(row[:3], i)
    index.balance()
    for vertex in body.data.vertices:
        _, i, distance = index.find(vertex.co)
        if distance > .0001:
            raise ValueError("人物蒙皮与当前素材不匹配。")
        row = rows[i]
        for k in range(3, 11, 2):
            if row[k+1] > 0:
                groups[int(row[k])].add([vertex.index], row[k+1], 'REPLACE')
    modifier = body.modifiers.new("PivotRig", 'ARMATURE')
    modifier.object = rig
    return rig


def performance(actor, frame):
    item, rig, body, parts = actor
    pose = item["poses"][frame]
    world = transform(item, item["locations"][0])
    matrices = []
    for i, (name, parent, x, y, z) in enumerate(request["joints"]):
        pivot = Matrix.Translation((x, -z, y))
        local = basis(pose["rotations"][i])
        if i == 0 or i == 2:
            local.translation = axis @ Vector(pose["offset" if i == 0 else "collar"])
        rig.pose.bones[name].matrix_basis = local
        matrices.append((matrices[parent] if parent >= 0 else Matrix.Identity(4)) @ pivot @ local @ pivot.inverted())
    for obj in parts:
        shapes = obj.data.shape_keys
        if shapes:
            for name, weight in pose["weights"].items():
                if name in shapes.key_blocks:
                    shapes.key_blocks[name].value = max(0, min(1, weight))
        if obj == body:
            continue
        name = obj.data["part"]
        if name.startswith(("Braid", "Embroidery", "Jade", "Brooch", "SilkScarf", "Pin", "Neckband", "StandingCollar", "Edging")) or (name.startswith("Knot") and item["model"] in ("guest", "director")):
            matrix = matrices[1] @ Matrix.Translation(axis @ Vector(pose["collar"]))
        else:
            matrix = matrices[2]
            if name.startswith("VitIris"):
                origin = Matrix.Translation(Vector(obj.data["origin"]))
                matrix = matrix @ origin @ basis([pose["eyeX"], pose["eyeY"], 0]) @ origin.inverted()
        obj.matrix_world = world @ matrix


def film_lights(scene, actors, indoor):
    if request.get("environment"):
        scene.world.use_nodes = True
        tree = scene.world.node_tree
        texture = tree.nodes.new("ShaderNodeTexEnvironment")
        texture.image = bpy.data.images.load(str(base / "environment.hdr"))
        background = next(n for n in tree.nodes if n.type == "BACKGROUND")
        background.inputs["Strength"].default_value = request["lighting"].get("intensity", .28 if indoor else .64)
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
    camera.data.dof.use_dof = bool(tour.get("aperture", bool(performers)))
    camera.data.dof.aperture_fstop = tour.get("aperture") or 3.2
    scene.render.film_transparent = False

    def frame(view, *_):
        number = min(count - 1, max(0, view.frame_current - 1))
        point = request["shots"][number]
        camera.location = point["position"]
        direction = Vector(point["target"]) - camera.location
        camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        camera.data.lens = camera.data.sensor_height / (2*math.tan(math.radians(point["fov"])/2))
        camera.data.dof.focus_distance = point["focus"]
        for actor in performers:
            performance(actor, number)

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
        parts = []
        if item.get("model") in ("hall", "atrium", "loft"):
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
                if item.get("emotion"):
                    parts.append(obj)
                    for material in mesh.materials:
                        if not material or not material.name.startswith("VitSkin") or not material.node_tree:
                            continue
                        for node in material.node_tree.nodes:
                            if node.type == "BSDF_PRINCIPLED" and "Subsurface Weight" in node.inputs:
                                node.inputs["Subsurface Weight"].default_value = .23
                                node.inputs["Subsurface Scale"].default_value = .003
                models.append(obj)
        if parts:
            body = next(obj for obj in parts if obj.data["part"].split(".")[0] in ("Tailored", "Silk"))
            performers.append((item, skeleton(item, body), body, parts))
            performance(performers[-1], 0)
    bpy.context.view_layer.update()
    output = base / ("output.mp4" if request.get("tour") else "output." + request["still"]["format"])
    shared["render_preview"](models, output)
    if not gpu():
        raise RuntimeError("渲染设备已离线。")
    if indoor or actors or request.get("tour") or request.get("environment"):
        film_lights(bpy.context.scene, actors, indoor)
    look = request.get("lighting", {})
    scene = bpy.context.scene
    scene.view_settings.exposure = math.log2(look.get("exposure", 1))
    if not request.get("environment"):
        scene.world.color = tuple(v * look.get("intensity", 1) for v in scene.world.color)
    for lamp in scene.objects:
        if lamp.type != 'LIGHT':
            continue
        lamp.data.use_shadow = look.get("shadows") != "off"
        if lamp.data.type == 'AREA' and look.get("shadows") == "sharp":
            lamp.data.size *= .08
        if (request.get("tour") or request.get("frame") or {}).get("sky") == "night":
            lamp.data.energy *= .46
    if request.get("frame"):
        shot = request["frame"]
        scene.render.film_transparent = False
        scene.camera.data.dof.use_dof = bool(shot["aperture"])
        scene.camera.data.dof.aperture_fstop = shot["aperture"] or 3.2
        scene.camera.data.dof.focus_distance = shot["focus"]
    if request.get("tour"):
        animate(bpy.context.scene, request["tour"], performers, output)
    else:
        bpy.ops.render.render(write_still=True)
    with output.open("rb") as stream:
        return {"digest": hashlib.file_digest(stream, "sha256").hexdigest()}


if __name__ == "__main__":
    result = probe() if request["action"] == "probe" else render()
    (base / "result.json").write_text(json.dumps(result), encoding="utf-8")
