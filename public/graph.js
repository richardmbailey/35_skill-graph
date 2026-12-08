import * as THREE from "/three/three.module.js";
export function graph(canvas) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: true,
    });
  } catch {}
  const backup = renderer ? null : document.createElement("canvas");
  if (backup) {
    canvas.replaceWith(backup);
    backup.id = "wires";
  }
  const scene = new THREE.Scene(),
    camera = new THREE.OrthographicCamera();
  return (w, h, paths, scale) => {
    const ctx = backup?.getContext("2d");
    if (ctx) {
      backup.width = w;
      backup.height = h;
    }
    if (renderer) {
      renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
      renderer.setSize(w, h, false);
      camera.left = 0;
      camera.right = w;
      camera.top = 0;
      camera.bottom = h;
      camera.near = 0.1;
      camera.far = 100;
      camera.position.z = 10;
      camera.updateProjectionMatrix();
      for (const obj of [...scene.children]) {
        obj.geometry.dispose();
        obj.material.dispose();
        scene.remove(obj);
      }
    }
    for (const { points, color, hot, membership } of paths) {
      const curve = new THREE.CubicBezierCurve(
        ...points.map(([x, y]) => new THREE.Vector2(x, y)),
      );
      const vertices = [],
        tri = (a, b, c) => vertices.push(a.x, a.y, 0, b.x, b.y, 0, c.x, c.y, 0);
      const pts = membership ? curve.getSpacedPoints(Math.max(4, Math.ceil(curve.getLength() / (6 * scale)))) : curve.getPoints(40);
      for (let i = 1; i < pts.length; i++) {
        if (membership && i % 3 === 0) continue;
        const a = pts[i - 1],
          b = pts[i],
          v = b.clone().sub(a).normalize(),
          n = new THREE.Vector2(-v.y, v.x).multiplyScalar((hot ? 2.7 : 1.8) * scale);
        let A = a.clone().add(n),
          B = a.clone().sub(n),
          C = b.clone().add(n),
          D = b.clone().sub(n);
        tri(A, B, C);
        tri(C, B, D);
      }
      const center = curve.getPoint(0.55),
        dir = curve.getTangent(0.55),
        normal = new THREE.Vector2(-dir.y, dir.x);
      if (!membership) tri(
        center.clone().addScaledVector(dir, 7 * scale),
        center.clone().addScaledVector(dir, -5 * scale).addScaledVector(normal, 6 * scale),
        center.clone().addScaledVector(dir, -5 * scale).addScaledVector(normal, -6 * scale),
      );
      if (ctx) {
        ctx.fillStyle = color;
        ctx.beginPath();
        for (let i = 0; i < vertices.length; i += 9) {
          ctx.moveTo(vertices[i], vertices[i + 1]);
          ctx.lineTo(vertices[i + 3], vertices[i + 4]);
          ctx.lineTo(vertices[i + 6], vertices[i + 7]);
          ctx.closePath();
        }
        ctx.fill();
      } else {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute(
          "position",
          new THREE.Float32BufferAttribute(vertices, 3),
        );
        scene.add(
          new THREE.Mesh(
            geometry,
            new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }),
          ),
        );
      }
    }
    renderer?.render(scene, camera);
  };
}
