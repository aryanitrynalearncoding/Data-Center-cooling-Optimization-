import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';

const THERMAL = { cool: 0x38bdf8, normal: 0x00e5a0, warm: 0xf59e0b, hot: 0xef4444 };
const ZONE_EDGE = [0x38bdf8, 0x00e5a0, 0xf59e0b, 0x22d3ee];

function tempColor(t) {
  if (t < -0.5) return new THREE.Color(THERMAL.cool);
  if (t < 0.5) return new THREE.Color(THERMAL.normal);
  if (t < 1.5) return new THREE.Color(THERMAL.warm);
  return new THREE.Color(THERMAL.hot);
}

export class DataCenterScene {
  constructor(container, { height = 380, fullscreen = false } = {}) {
    this.container = container;
    this.height = height;
    this.fullscreen = fullscreen;
    this.zones = [];
    this.targetEmissive = [];
    this.statusLights = [];
    this.airflow = null;
    this.emergencyFlash = false;
    this.safeMode = false;
    this.flashInterval = null;
    this.frameSkip = 0;
    this.lastTemps = [0, 0, 0, 0];
    this._resizeObs = null;
    this._init();
  }

  _init() {
    const w = this.container.clientWidth || 800;
    const h = this.height;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x050810);
    this.scene.fog = new THREE.FogExp2(0x0a0e1a, 0.022);

    this.camera = new THREE.PerspectiveCamera(52, w / h, 0.1, 120);
    this.camera.position.set(14, 10, 20);
    this.camera.lookAt(0, 3, 0);

    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    this.renderer.setSize(w, h);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.35;
    this.container.appendChild(this.renderer.domElement);

    this.labelRenderer = new CSS2DRenderer();
    this.labelRenderer.setSize(w, h);
    this.labelRenderer.domElement.style.cssText = 'position:absolute;top:0;left:0;pointer-events:none';
    this.container.appendChild(this.labelRenderer.domElement);

    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.target.set(0, 3, 0);
    this.controls.enableDamping = true;
    this.controls.autoRotate = true;
    this.controls.autoRotateSpeed = 0.35;
    this.controls.minDistance = 12;
    this.controls.maxDistance = 35;

    const room = new THREE.Mesh(
      new THREE.BoxGeometry(28, 10, 18),
      new THREE.MeshStandardMaterial({
        color: 0x080c14, metalness: 0.85, roughness: 0.45, side: THREE.BackSide,
      })
    );
    room.position.y = 5;
    this.scene.add(room);

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(26, 16),
      new THREE.MeshStandardMaterial({
        color: 0x0a0e1a, metalness: 0.95, roughness: 0.15,
        envMapIntensity: 0.5,
      })
    );
    floor.rotation.x = -Math.PI / 2;
    this.scene.add(floor);

    const grid = new THREE.GridHelper(26, 40, 0x22d3ee, 0x152238);
    grid.position.y = 0.03;
    grid.material.opacity = 0.35;
    grid.material.transparent = true;
    this.scene.add(grid);

    this.scene.add(new THREE.AmbientLight(0x1a2a6c, 0.45));
    const hemi = new THREE.HemisphereLight(0x38bdf8, 0x050810, 0.35);
    this.scene.add(hemi);

    [-9, -3, 3, 9].forEach((x, zi) => {
      this.zones.push(this._buildRack(x, zi, ['Zone A', 'Zone B', 'Zone C', 'Zone D'][zi]));
      this.targetEmissive.push(tempColor(0));
    });

    this._buildAirflow();
    this._buildDust();

    this._resizeObs = new ResizeObserver(() => this.resize());
    this._resizeObs.observe(this.container);
    this._animate();
  }

  _buildAirflow() {
    const n = 60;
    const pos = new Float32Array(n * 3);
    const vel = [];
    for (let i = 0; i < n; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 20;
      pos[i * 3 + 1] = Math.random() * 8;
      pos[i * 3 + 2] = (Math.random() - 0.5) * 12;
      vel.push({ y: 0.02 + Math.random() * 0.03, x: (Math.random() - 0.5) * 0.01 });
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.airflow = new THREE.Points(g, new THREE.PointsMaterial({
      color: 0x22d3ee, size: 0.06, transparent: true, opacity: 0.45, blending: THREE.AdditiveBlending,
    }));
    this.airflow.userData.vel = vel;
    this.scene.add(this.airflow);
  }

  _buildDust() {
    const dust = new Float32Array(50 * 3);
    for (let i = 0; i < 50; i++) {
      dust[i * 3] = (Math.random() - 0.5) * 24;
      dust[i * 3 + 1] = Math.random() * 9;
      dust[i * 3 + 2] = (Math.random() - 0.5) * 14;
    }
    const dg = new THREE.BufferGeometry();
    dg.setAttribute('position', new THREE.BufferAttribute(dust, 3));
    this.scene.add(new THREE.Points(dg, new THREE.PointsMaterial({
      color: 0x64748b, size: 0.025, transparent: true, opacity: 0.3,
    })));
  }

  _buildRack(x, zi, name) {
    const group = new THREE.Group();
    group.position.set(x, 0, 0);
    const edgeColor = ZONE_EDGE[zi];

    const frameGeo = new THREE.BoxGeometry(2.2, 8, 1.8);
    const frame = new THREE.Mesh(frameGeo, new THREE.MeshStandardMaterial({
      color: 0x0f1525, metalness: 0.75, roughness: 0.35,
      emissive: edgeColor, emissiveIntensity: 0.08,
    }));
    frame.position.y = 4;
    group.add(frame);

    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(frameGeo),
      new THREE.LineBasicMaterial({ color: edgeColor, transparent: true, opacity: 0.9 })
    );
    edges.position.copy(frame.position);
    group.add(edges);

    const units = [];
    const lights = [];
    for (let u = 0; u < 10; u++) {
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1.85, 0.48, 1.45),
        new THREE.MeshStandardMaterial({
          color: 0x0a1020,
          emissive: edgeColor,
          emissiveIntensity: 1.4,
          metalness: 0.4,
          roughness: 0.45,
        })
      );
      mesh.position.set(0, 0.65 + u * 0.65, 0);
      group.add(mesh);
      units.push(mesh);

      const led = new THREE.Mesh(
        new THREE.BoxGeometry(0.06, 0.06, 0.02),
        new THREE.MeshBasicMaterial({ color: edgeColor })
      );
      led.position.set(0.95, 0.65 + u * 0.65, 0.72);
      group.add(led);
      lights.push(led);
    }
    this.statusLights.push(...lights);

    const colLight = new THREE.PointLight(edgeColor, 2.2, 10);
    colLight.position.set(0, 8.5, 0.5);
    group.add(colLight);

    const floorGlow = new THREE.Mesh(
      new THREE.CircleGeometry(1.4, 24),
      new THREE.MeshBasicMaterial({ color: edgeColor, transparent: true, opacity: 0.2, depthWrite: false })
    );
    floorGlow.rotation.x = -Math.PI / 2;
    floorGlow.position.y = 0.05;
    group.add(floorGlow);

    const labelEl = document.createElement('div');
    labelEl.className = 'rack-label-3d';
    labelEl.innerHTML = `<strong>${name}</strong><br><span class="rack-temp">--°C</span>`;
    const label = new CSS2DObject(labelEl);
    label.position.set(0, 9.4, 0);
    group.add(label);

    this.scene.add(group);
    return { group, units, light: colLight, labelEl, floorGlow, zi };
  }

  resize() {
    const w = this.container.clientWidth;
    const h = this.fullscreen ? this.container.clientHeight : this.height;
    if (!w || !h) return;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h);
    this.labelRenderer.setSize(w, h);
  }

  setTemps(temps, celsiusTemps) {
    this.lastTemps = temps || [0, 0, 0, 0];
    temps.forEach((t, i) => {
      if (this.safeMode) this.targetEmissive[i] = new THREE.Color(THERMAL.warm);
      else this.targetEmissive[i] = tempColor(t);
      if (this.zones[i]?.labelEl && celsiusTemps) {
        this.zones[i].labelEl.querySelector('.rack-temp').textContent =
          `${celsiusTemps[i]?.toFixed(1) ?? '--'}°C`;
      }
    });
  }

  setEmergency(on) {
    this.emergencyFlash = on;
    if (on) {
      this.controls.autoRotate = false;
      if (this.flashInterval) clearInterval(this.flashInterval);
      let st = true;
      this.flashInterval = setInterval(() => {
        const c = st ? THERMAL.hot : 0x000000;
        this.zones.forEach(z => z.units.forEach(m => {
          m.material.emissive.setHex(c);
          m.material.emissiveIntensity = st ? 2.5 : 0;
        }));
        st = !st;
      }, 200);
    } else {
      if (this.flashInterval) clearInterval(this.flashInterval);
      this.controls.autoRotate = true;
      this.applyEmissiveTargets();
    }
  }

  setSafeMode(on) {
    this.safeMode = on;
    if (on) this.targetEmissive.forEach((_, i) => { this.targetEmissive[i] = new THREE.Color(THERMAL.warm); });
    else this.lastTemps.forEach((t, i) => { this.targetEmissive[i] = tempColor(t); });
  }

  applyEmissiveTargets() {
    this.zones.forEach((z, i) => {
      const c = this.targetEmissive[i];
      z.units.forEach(m => { m.material.emissive.copy(c); m.material.emissiveIntensity = 1.4; });
      z.light.color.copy(c);
      z.floorGlow.material.color.copy(c);
    });
  }

  _animateAirflow() {
    if (!this.airflow) return;
    const pos = this.airflow.geometry.attributes.position;
    const vel = this.airflow.userData.vel;
    for (let i = 0; i < vel.length; i++) {
      pos.array[i * 3 + 1] += vel[i].y;
      pos.array[i * 3] += vel[i].x;
      if (pos.array[i * 3 + 1] > 9) pos.array[i * 3 + 1] = 0.2;
    }
    pos.needsUpdate = true;
  }

  _animate() {
    requestAnimationFrame(() => this._animate());
    this.frameSkip++;
    if (this.frameSkip % 2 !== 0) return;

    this.controls.update();
    this._animateAirflow();

    const t = Date.now() * 0.001;
    this.statusLights.forEach((led, i) => {
      const blink = 0.4 + 0.6 * Math.abs(Math.sin(t * 3 + i * 0.7));
      led.material.opacity = blink;
      led.visible = blink > 0.35;
    });

    if (!this.emergencyFlash) {
      this.zones.forEach((z, i) => {
        const target = this.targetEmissive[i];
        const temp = this.lastTemps[i] ?? 0;
        z.units.forEach(mesh => {
          mesh.material.emissive.lerp(target, 0.07);
          mesh.material.emissiveIntensity = 1.2 + Math.max(0, temp) * 0.3;
          if (temp >= 1.5) {
            const sy = 1 + Math.sin(t * 8) * 0.02;
            mesh.scale.set(1, sy, 1);
          } else mesh.scale.set(1, 1, 1);
        });
        z.light.intensity = 1.8 + Math.sin(t * 2 + i) * 0.4;
        z.light.color.copy(target);
        z.floorGlow.material.color.copy(target);
      });
    }

    this.renderer.render(this.scene, this.camera);
    this.labelRenderer.render(this.scene, this.camera);
  }

  dispose() {
    if (this._resizeObs) this._resizeObs.disconnect();
    if (this.flashInterval) clearInterval(this.flashInterval);
    this.renderer.dispose();
  }
}
