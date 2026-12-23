"""仅由桌面端的固定后台命令调用。参数由本机适配器校验，不读取用户脚本。"""
import json
import hashlib
import math
from pathlib import Path

# pyrefly: ignore[missing-import]
import bpy
# pyrefly: ignore[missing-import]
from mathutils import Matrix, Vector

base = Path(__file__).resolve().parent
request = json.loads((base / "request.json").read_text(encoding="utf-8"))
action = request["action"]


def stage(name):
    if "still" in request:
        print("PIVOT_STAGE=" + name, flush=True)


def select_eevee(scene):
    # 4.2 开始采用新引擎，后续版本更换了枚举名。
    if bpy.app.version >= (4, 2, 0) and hasattr(getattr(scene, "eevee", None), "taa_render_samples"):
        for identifier in ("BLENDER_EEVEE_NEXT", "BLENDER_EEVEE"):
            try:
                scene.render.engine = identifier
                return True
            except TypeError:
                continue
    return False


def optix_devices():
    try:
        prefs = bpy.context.preferences.addons["cycles"].preferences
        return [device for device in prefs.get_devices_for_type("OPTIX") if device.type == "OPTIX"]
    except (KeyError, AttributeError, RuntimeError):
        return []


def probe():
    scene = bpy.context.scene
    cycles = bool(bpy.app.build_options.cycles and hasattr(scene, "cycles"))
    oidn = False
    if cycles:
        try:
            scene.cycles.denoiser = "OPENIMAGEDENOISE"
            oidn = scene.cycles.denoiser == "OPENIMAGEDENOISE"
        except (TypeError, AttributeError):
            pass
    return {"cycles": cycles, "eeveeNext": select_eevee(scene), "oidn": oidn,
            "optix": cycles and bool(optix_devices()), "exr": bool(bpy.app.build_options.image_openexr)}


def open_copy():
    # 只读用户刚刚选定的文件副本，不加载其界面，不运行内嵌脚本。
    bpy.ops.wm.open_mainfile(filepath=str(base / "input.blend"), load_ui=False, use_scripts=False)
    return bpy.context.scene


def object_rotation_degrees(item):
    if item.rotation_mode == "QUATERNION":
        euler = item.rotation_quaternion.to_euler("XYZ")
    elif item.rotation_mode == "AXIS_ANGLE":
        angle = item.rotation_axis_angle[0]
        axis = Vector(item.rotation_axis_angle[1:])
        euler = Matrix.Rotation(angle, 3, axis).to_euler("XYZ") if axis.length > 0 else item.rotation_euler
    else:
        euler = item.rotation_euler.to_matrix().to_euler("XYZ")
    return [math.degrees(x) for x in euler]


def inspect_scene():
    scene = open_copy()
    objects = list(scene.objects)[:100]
    return {
        "objectCount": len(scene.objects),
        "objects": [
            {"name": item.name[:100], "type": item.type, "dimensions": list(item.dimensions),
             "location": list(item.location), "rotation": object_rotation_degrees(item)}
            for item in objects
        ],
        "materials": [item.name[:100] for item in list(bpy.data.materials)[:100]],
        "camera": scene.camera.name if scene.camera else None,
        "truncated": len(scene.objects) > 100 or len(bpy.data.materials) > 100,
    }


def make_material(spec):
    material = bpy.data.materials.new("Pivot")
    material.diffuse_color = (*spec.get("color", [0.12, 0.42, 0.76]), 1)
    material.metallic = spec.get("metallic", 0)
    material.roughness = spec.get("roughness", 0.45)
    material.use_nodes = True
    shader = next((n for n in material.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None) if material.node_tree else None
    if shader is not None:
        shader.inputs["Base Color"].default_value = material.diffuse_color
        shader.inputs["Roughness"].default_value = material.roughness
        shader.inputs["Metallic"].default_value = material.metallic
    return material


def apply_cutters(model, spec):
    height = spec["dimensions"][2]
    for tool in spec.get("cutters", []):
        add = tool["operation"] == "add"
        offset = Vector((tool.get("x", 0), tool.get("y", 0), height * 0.75 if add else 0))
        bpy.ops.mesh.primitive_cylinder_add(vertices=48, radius=tool["diameter"] / 2,
                                           depth=height if add else height * 2, location=model.location + offset)
        cylinder = bpy.context.object
        modifier = model.modifiers.new("Pivot", "BOOLEAN")
        modifier.object = cylinder
        modifier.solver = "EXACT"
        modifier.operation = {"subtract": "DIFFERENCE", "add": "UNION", "intersect": "INTERSECT"}[tool["operation"]]
        bpy.context.view_layer.objects.active = model
        bpy.ops.object.modifier_apply(modifier=modifier.name)
        bpy.data.objects.remove(cylinder, do_unlink=True)
        if not model.data.polygons:
            raise ValueError("布尔运算结果为空，请检查直径和位置。")


def create_model(spec):
    operation = {
        "cube": bpy.ops.mesh.primitive_cube_add,
        "sphere": bpy.ops.mesh.primitive_uv_sphere_add,
        "cylinder": bpy.ops.mesh.primitive_cylinder_add,
    }[spec["shape"]]
    operation(location=spec.get("location", [0, 0, 0]))
    model = bpy.context.object
    model.dimensions = spec["dimensions"]
    bpy.context.view_layer.update()
    bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
    apply_cutters(model, spec)
    model.rotation_euler = [math.radians(value) for value in spec.get("rotation", [0, 0, 0])]
    # 布尔修改器可能保留空材质槽。将原面与新切面统一指向本物体的材质。
    model.data.materials.clear()
    model.data.materials.append(make_material(spec))
    for face in model.data.polygons:
        face.material_index = 0
    bpy.context.view_layer.update()
    return model


def revise_copy():
    scene = open_copy()
    model = scene.objects.get(request["objectName"])
    # 只调整静态、独立的本地网格。禁止写回链接数据或修改共享材质。
    if (not model or model.type != "MESH" or model.library or model.parent or model.constraints
            or model.animation_data or model.modifiers or model.data.library or model.data.users != 1
            or model.data.animation_data or model.data.shape_keys or model.users_scene != (scene,)):
        raise ValueError("请选择独立的静态网格。")
    if "dimensions" in request:
        if min(model.dimensions) <= 0:
            raise ValueError("无法调整零尺寸网格。")
        model.dimensions = request["dimensions"]
        bpy.context.view_layer.update()
        # 直接变换独立网格顶点并重置缩放，兼容隐藏或不在活动视图层中的物体。
        model.data.transform(Matrix.Diagonal((model.scale.x, model.scale.y, model.scale.z, 1.0)))
        model.scale = (1.0, 1.0, 1.0)
        model.data.update()
    if "location" in request:
        model.location = request["location"]
    if "rotation" in request:
        model.rotation_mode = "XYZ"
        model.rotation_euler = [math.radians(x) for x in request["rotation"]]
    if "color" in request:
        material = make_material(request)
        model.data.materials.clear()
        model.data.materials.append(material)
    bpy.context.view_layer.update()
    bpy.ops.wm.save_as_mainfile(filepath=str(base / "output.blend"), copy=True)
    return {"format": "blend", "objectName": model.name, "dimensions": list(model.dimensions)}


def configure_still(scene, still):
    if still["engine"] == "cycles":
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = still["samples"]
        scene.cycles.use_denoising = still["denoiser"] != "none"
        if still["denoiser"] == "optix":
            devices = optix_devices()
            if not devices:
                raise ValueError("本机不再支持 OptiX。")
            bpy.context.preferences.addons["cycles"].preferences.compute_device_type = "OPTIX"
            for device in devices:
                device.use = True
            scene.cycles.denoiser = "OPTIX"
        elif still["denoiser"] == "oidn":
            scene.cycles.denoiser = "OPENIMAGEDENOISE"
            scene.cycles.denoising_use_gpu = False
    elif still["engine"] == "eevee_next" and select_eevee(scene):
        scene.eevee.taa_render_samples = still["samples"]
    else:
        raise ValueError("本机不支持指定的渲染引擎。")
    width, height = map(int, still["resolution"].split("x"))
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    settings = scene.render.image_settings
    settings.file_format = {"exr": "OPEN_EXR", "png": "PNG"}[still["format"]]
    settings.color_mode = "RGB"
    settings.color_depth = "16" if still["format"] == "exr" else "8"
    if still["format"] == "exr":
        settings.exr_codec = "ZIP"
    spec = still["camera"]
    bpy.ops.object.camera_add(location=spec["position"])
    camera = bpy.context.object
    back = (camera.location - Vector(spec["target"])).normalized()
    right = Vector(spec["up"]).cross(back).normalized()
    camera.rotation_euler = Matrix((right, back.cross(right), back)).transposed().to_euler()
    camera.data.sensor_fit = "VERTICAL"
    camera.data.lens = camera.data.sensor_height / (2 * math.tan(math.radians(spec["fov"]) / 2))
    camera.data.clip_end = spec["far"]
    camera.data.clip_start = spec["near"]
    scene.camera = camera


def render_preview(models, output):
    scene = bpy.context.scene
    still = request.get("still")
    scene.render.resolution_percentage = 100
    scene.render.filepath = "//Pivot-" if action == "create" else str(output)
    scene.world = bpy.data.worlds.new("Pivot")
    scene.world.color = (0.16, 0.18, 0.22)
    corners = [model.matrix_world @ Vector(point) for model in models for point in model.bound_box]
    low = Vector(min(point[i] for point in corners) for i in range(3))
    high = Vector(max(point[i] for point in corners) for i in range(3))
    radius = max((high - low).length / 2, 0.001)
    center = (low + high) / 2
    if still:
        configure_still(scene, still)
    else:
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = 12
        scene.render.resolution_x = scene.render.resolution_y = 768
        scene.render.image_settings.file_format = "PNG"
        direction = {"perspective": (1, -1.5, 1), "front": (0, -1, 0), "side": (1, 0, 0),
                     "top": (0, 0, 1)}[request.get("view", "perspective")]
        bpy.ops.object.camera_add(location=center + Vector(direction).normalized() * radius * 3.6)
        camera = bpy.context.object
        camera.rotation_euler = (center - camera.location).to_track_quat("-Z", "Y").to_euler()
        camera.data.clip_start = radius * 0.01
        camera.data.clip_end = radius * 10
        scene.camera = camera
    key, fill, size = {"studio": (460, 220, 3), "soft": (360, 310, 5),
                       "contrast": (620, 60, 1)}[(still or request).get("lighting", "studio")]
    for offset, power in [((-2, -3, 4), key), ((3, 1, 2), fill)]:
        bpy.ops.object.light_add(type="AREA", location=center + Vector(offset) * radius)
        light = bpy.context.object
        light.rotation_euler = (center - light.location).to_track_quat("-Z", "Y").to_euler()
        light.data.energy = power * radius**2
        light.data.size = size * radius
    if action == "render":
        stage("rendering")
        bpy.ops.render.render(write_still=True)


def generate():
    stage("modeling")
    bpy.ops.wm.read_factory_settings(use_empty=True)
    models = [create_model(spec) for spec in [request] + request.get("parts", [])]
    fmt = {"create": "blend", "render": request.get("still", {}).get("format", "png"), "export": request.get("format")}[action]
    output = base / ("output." + fmt)
    if fmt == "blend":
        if "still" in request:
            render_preview(models, output)
            stage("encoding")
            bpy.ops.wm.save_as_mainfile(filepath=str(output), copy=True, compress=False)
        else:
            bpy.ops.wm.save_as_mainfile(filepath=str(output), copy=True)
    elif fmt in ("png", "exr"):
        render_preview(models, output)
    elif fmt == "glb":
        bpy.ops.export_scene.gltf(filepath=str(output), export_format="GLB")
    elif fmt == "obj":
        bpy.ops.wm.obj_export(filepath=str(output), export_materials=False)
    elif fmt == "stl":
        bpy.ops.wm.stl_export(filepath=str(output))
    if not output.is_file():
        raise RuntimeError("没有生成指定文件。")
    report = {"format": fmt, "objectCount": len(models), "shape": request["shape"], "dimensions": request["dimensions"]}
    if "still" in request:
        if fmt != "blend":
            stage("encoding")
        digest = hashlib.sha256()
        with output.open("rb") as content:
            for chunk in iter(lambda: content.read(1024 * 1024), b""):
                digest.update(chunk)
        report["contentDigest"] = digest.hexdigest()
    return report


if __name__ == "__main__":
    result = {"probe": probe, "inspect": inspect_scene, "revise": revise_copy}.get(action, generate)()
    result["version"] = bpy.app.version_string
    (base / "result.json").write_text(json.dumps(result, allow_nan=False), encoding="utf-8")
