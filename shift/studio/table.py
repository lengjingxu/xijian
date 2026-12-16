import bpy,math,random,os
from mathutils import Vector
bpy.ops.wm.read_factory_settings(use_empty=True)
scene=bpy.context.scene
scene.render.engine='CYCLES';scene.cycles.samples=5;scene.cycles.max_bounces=3;scene.cycles.use_denoising=True
scene.render.resolution_x=1000;scene.render.resolution_y=700;scene.render.resolution_percentage=100
scene.render.image_settings.file_format='JPEG';scene.render.image_settings.quality=94
scene.world=bpy.data.worlds.new('Day');scene.world.color=(.38,.4,.44)
def material(name,color,rough=.4,metal=0):
 mat=bpy.data.materials.new(name);mat.use_nodes=True;shader=mat.node_tree.nodes.get('Principled BSDF');shader.inputs['Base Color'].default_value=(*color,1);shader.inputs['Roughness'].default_value=rough;shader.inputs['Metallic'].default_value=metal;return mat
wood=material('oak',(.39,.2,.08));dark=material('walnut',(.09,.04,.019));cream=material('ceramic',(.95,.93,.87),.22);ink=material('ink',(.016,.027,.031));green=material('moss',(.05,.14,.11));silver=material('steel',(.65,.68,.69),.25,.8);wine=material('clay',(.38,.065,.016));gold=material('gold',(.76,.48,.14),.35,.5);cloth=material('linen',(.75,.7,.57));floor=material('tiles',(.24,.22,.2));tea=material('tea',(.15,.043,.003))
nt=wood.node_tree;coord=nt.nodes.new('ShaderNodeTexCoord');mapping=nt.nodes.new('ShaderNodeMapping');mapping.inputs['Scale'].default_value=(2,34,3);noise=nt.nodes.new('ShaderNodeTexNoise');noise.inputs['Scale'].default_value=3;noise.inputs['Detail'].default_value=5;ramp=nt.nodes.new('ShaderNodeValToRGB');ramp.color_ramp.elements[0].color=(.12,.048,.018,1);ramp.color_ramp.elements[1].color=(.66,.38,.16,1)
for out,inp in [(coord.outputs['Generated'],mapping.inputs[0]),(mapping.outputs[0],noise.inputs[0]),(noise.outputs[0],ramp.inputs[0]),(ramp.outputs[0],nt.nodes.get('Principled BSDF').inputs[0])]:nt.links.new(out,inp)
def finish(mat,bevel=.005):
 obj=bpy.context.object;obj.data.materials.append(mat)
 if bevel:
  mod=obj.modifiers.new('edge','BEVEL');mod.width=bevel;mod.segments=3
 return obj
def cube(x,y,z,w,h,d,mat,b=.006,rot=0):
 bpy.ops.mesh.primitive_cube_add(location=(x,y,z));obj=bpy.context.object;obj.dimensions=(w,h,d);bpy.ops.object.transform_apply(location=False,rotation=False,scale=True);obj.rotation_euler.z=rot;return finish(mat,b)
def disc(x,y,z,r,h,mat,r2=None):
 bpy.ops.mesh.primitive_cone_add(vertices=72,radius1=r,radius2=r2 or r,depth=h,location=(x,y,z));return finish(mat,min(h/4,.005))
def ring(x,y,z,r,t,mat):
 bpy.ops.mesh.primitive_torus_add(major_segments=72,minor_segments=10,major_radius=r,minor_radius=t,location=(x,y,z));return finish(mat,0)
cube(0,0,-.8,8,8,.06,floor);cube(0,1.03,-.22,6,.5,.45,green,.055);cube(0,1.32,.04,5,.16,1.13,green,.05)
for i in range(-20,21):cube(i*.11,1.215,.23,.105,.095,.73,green,.022)
for x,y in [(0,-.79),(-.83,0),(.83,0)]:
 cube(x,y,-.29,.45,.44,.1,dark,.035);cube(x,y,-.227,.425,.412,.065,cloth,.03);cube(x*1.23,y*1.23,-.03,.45 if not x else .06,.45 if not y else .06,.36,dark,.028)
for x in [-1.65,0,1.65]:
 disc(x,0,-.42,.105,.72,ink);disc(x,0,-.061,.704,.04,dark);disc(x,0,-.026,.7,.051,wood)
cube(0,.456,.012,.28,.09,.024,dark);cube(0,.46,.095,.235,.025,.165,ink,.012);cube(0,.442,.047,.17,.006,.003,gold)
bpy.ops.object.text_add(location=(0,.441,.108),rotation=(math.pi/2,0,0));text=bpy.context.object;text.data.align_x='CENTER';text.data.align_y='CENTER';text.data.size=.096;text.data.extrude=.001;text.data.materials.append(cream)
for x in [.31,.395]:disc(x,.37,.07,.036,.14,ink);disc(x,.37,.149,.029,.02,gold)
disc(-.365,.365,.078,.049,.156,cream,.038)
for i in range(10):
 angle=i*.628;bpy.ops.mesh.primitive_uv_sphere_add(segments=14,ring_count=8,location=(-.365+.053*math.sin(angle),.365+.053*math.cos(angle),.199+i*.006));leaf=finish(green,0);leaf.scale=(.032,.078,.018);leaf.rotation_euler=(.35,0,-angle)
start=set(scene.objects)
for x,y,r in [(-.288,-.085,.169),(.203,-.168,.153),(.06,.155,.128)]:
 disc(x,y,.016,r*.78,.032,cream,r);ring(x,y,.032,r*.975,.006,cream);ring(x,y,.034,r*.92,.002,ink);disc(x,y,.033,r*.48,.002,wine)
 for i in range(10):
  angle=i*2.39;cube(x+.08*math.cos(angle)*i/11,y+.08*math.sin(angle)*i/11,.04,.025,.018,.012,[wine,green,cloth][i%3],.004,angle)
for x,y in [(-.14,-.355),(.35,.125)]:
 disc(x,y,.054,.045,.108,cream,.061);disc(x,y,.108,.054,.002,tea);ring(x,y,.109,.058,.004,cream)
for x in [-.05,-.027]:cube(x,-.20,.011,.009,.25,.012,dark,.003,.27)
for i in range(3):cube(.39+i*.014,-.08,.012+i*.009,.09,.128,.007,cream,.002,.75+i*.15)
residue=set(scene.objects)-start
bpy.ops.object.camera_add(location=(.40,-1.92,1.92));camera=bpy.context.object;camera.data.lens=49;scene.camera=camera;camera.rotation_euler=(Vector((0,.018,.045))-camera.location).to_track_quat('-Z','Y').to_euler()
bpy.ops.object.light_add(type='AREA',location=(-1.6,-.6,2.8));key=bpy.context.object;key.data.shape='DISK';key.data.size=2.2;key.data.color=(1,.86,.68);key.rotation_euler=(-key.location).to_track_quat('-Z','Y').to_euler()
for n in [5,1,2,3,4,6,7,8]:
 text.data.body='T%02d'%n
 for index,stage in enumerate(['left','review','clean','rework']):
  for obj in residue:obj.hide_render=stage=='clean'
  key.data.energy=[173,208,185,155][index];key.location.x=-1.6+index*.08
  scene.render.filepath=os.path.abspath('frames/%s-%s.jpg'%(text.data.body,stage));bpy.ops.render.render(write_still=True)
