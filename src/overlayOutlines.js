import * as THREE from 'three';
import { EdgesGeometry } from 'three';

export const createVisibleOutlineOverlay = (renderer, scene, camera) => {
	const dpr = renderer.getPixelRatio();
	//This is for subsampling to improve performance on high-DPR displays, please feel free to adjust
	const ss = dpr <= 1 ? 1.0 : (dpr === 2 ? 0.80 : 0.75);

	const size = new THREE.Vector2();

	const pathsCache = new Map();
	let lastComputedPaths = [];

	let idTarget = null;
	let outlineTarget = null;

	const idMaterials = new Map();
	const depthMaterial = new THREE.MeshBasicMaterial({ colorWrite: false });

	const trackedObjects = new Map();
	let nextId = 1;

	let cachedShader = null;
	let cachedLUTSize = 0;
	let needsShaderUpdate = true;

	const fsQuad = new THREE.Mesh(
		new THREE.PlaneGeometry(2, 2),
		new THREE.MeshBasicMaterial({ transparent: true, depthTest: false })
	);
	const fsScene = new THREE.Scene();
	fsScene.add(fsQuad);
	const fsCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

	const encodeIdToColor = (id) => {
		return new THREE.Color(
			((id >> 16) & 0xFF) / 255,
			((id >> 8) & 0xFF) / 255,
			(id & 0xFF) / 255
		);
	};

	const ensureRenderTargets = () => {
		renderer.getSize(size);
		const w = Math.max(1, Math.floor(size.x * dpr * ss));
		const h = Math.max(1, Math.floor(size.y * dpr * ss));

		if (!idTarget || idTarget.width !== w || idTarget.height !== h) {
			idTarget?.dispose();
			idTarget = new THREE.WebGLRenderTarget(w, h, {
				minFilter: THREE.NearestFilter,
				magFilter: THREE.NearestFilter,
				format: THREE.RGBAFormat,
				type: THREE.UnsignedByteType,
				depthBuffer: true
			});
		}

		if (!outlineTarget || outlineTarget.width !== w || outlineTarget.height !== h) {
			outlineTarget?.dispose();
			outlineTarget = new THREE.WebGLRenderTarget(w, h, {
				minFilter: THREE.LinearFilter,
				magFilter: THREE.LinearFilter,
				format: THREE.RGBAFormat,
				type: THREE.UnsignedByteType,
				depthBuffer: false
			});
		}
	};

	const collectObjects = () => {
		const objects = [];
		const currentUuids = new Set();
		let objectsChanged = false;

		scene.traverse(obj => {
			if (obj.isMesh && obj.stroke && obj.visible && obj.geometry) {
				currentUuids.add(obj.uuid);

				if (!trackedObjects.has(obj.uuid)) {
					const id = nextId++;
					const idColor = encodeIdToColor(id);

					const strokeColor = obj.stroke.color;
					const normalizedColor = typeof strokeColor === 'number'
						? strokeColor
						: (strokeColor instanceof THREE.Color ? strokeColor.getHex() : 0xffffff);

					trackedObjects.set(obj.uuid, {
						id,
						idColor,
						color: normalizedColor,
						width: obj.stroke.width || 1,
						opacity: obj.stroke.opacity || 1
					});

					idMaterials.set(obj.uuid, new THREE.MeshBasicMaterial({ color: idColor }));
					objectsChanged = true;
				} else {
					const tracked = trackedObjects.get(obj.uuid);

					const currentColor = obj.stroke.color;
					const newWidth = obj.stroke.width || 1;
					const newOpacity = obj.stroke.opacity || 1;

					const colorChanged = (typeof currentColor === 'number' && tracked.color !== currentColor) ||
					                    (currentColor instanceof THREE.Color && tracked.color !== currentColor.getHex());

					if (colorChanged || tracked.width !== newWidth || tracked.opacity !== newOpacity) {
						tracked.color = typeof currentColor === 'number' ? currentColor : currentColor.getHex();
						tracked.width = newWidth;
						tracked.opacity = newOpacity;
						objectsChanged = true;
					}
				}

				objects.push(obj);
			}
		});

		for (const uuid of trackedObjects.keys()) {
			if (!currentUuids.has(uuid)) {
				trackedObjects.delete(uuid);
				idMaterials.get(uuid)?.dispose();
				idMaterials.delete(uuid);
				pathsCache.delete(uuid);
				objectsChanged = true;
			}
		}

		if (objectsChanged) {
			needsShaderUpdate = true;
		}

		return { objects, changed: objectsChanged };
	};

	const computeEdgePaths = (objects) => {
		const paths = [];
		const tempMatrix = new THREE.Matrix4();
		const tempVector = new THREE.Vector3();

		objects.forEach(obj => {
			const uuid = obj.uuid;
			const tracked = trackedObjects.get(uuid);
			if (!tracked) return;

			if (pathsCache.has(uuid) && !obj.matrixWorldNeedsUpdate) {
				const cached = pathsCache.get(uuid);
				paths.push({
					...cached,
					screenPoints: projectToScreen(cached.worldPoints, camera, renderer)
				});
				return;
			}

			const edges = new EdgesGeometry(obj.geometry, 1);
			const edgePositions = edges.attributes.position;

			const worldPoints = [];
			tempMatrix.copy(obj.matrixWorld);

			for (let i = 0; i < edgePositions.count; i += 2) {
				const p1 = tempVector.set(
					edgePositions.getX(i),
					edgePositions.getY(i),
					edgePositions.getZ(i)
				).applyMatrix4(tempMatrix);

				const p2 = tempVector.set(
					edgePositions.getX(i + 1),
					edgePositions.getY(i + 1),
					edgePositions.getZ(i + 1)
				).applyMatrix4(tempMatrix);

				worldPoints.push(
					{ x: p1.x, y: p1.y, z: p1.z },
					{ x: p2.x, y: p2.y, z: p2.z }
				);
			}

			const screenPoints = projectToScreen(worldPoints, camera, renderer);

			const pathData = {
				uuid,
				type: 'edges',
				worldPoints,
				screenPoints,
				color: tracked.color,
				width: tracked.width,
				opacity: tracked.opacity,
				edgeCount: worldPoints.length / 2
			};

			pathsCache.set(uuid, pathData);
			paths.push(pathData);

			edges.dispose();
		});

		return paths;
	};

	const projectToScreen = (worldPoints, camera, renderer) => {
		const screenPoints = [];
		const tempV = new THREE.Vector3();
		const w = renderer.domElement.width;
		const h = renderer.domElement.height;

		for (let i = 0; i < worldPoints.length; i++) {
			const wp = worldPoints[i];
			tempV.set(wp.x, wp.y, wp.z);
			tempV.project(camera);

			screenPoints.push({
				x: (tempV.x * 0.5 + 0.5) * w,
				y: (1 - (tempV.y * 0.5 + 0.5)) * h,
				z: tempV.z
			});
		}

		return screenPoints;
	};

	const renderIdMask = (objects) => {
		const prevTarget = renderer.getRenderTarget();
		const prevClearColor = renderer.getClearColor(new THREE.Color());
		const prevClearAlpha = renderer.getClearAlpha();

		renderer.setRenderTarget(idTarget);
		renderer.setClearColor(0x000000, 0);
		renderer.clear(true, true, true);

		const originalMaterials = new Map();

		scene.traverse(obj => {
			if (obj.isMesh && !obj.stroke && obj.visible && obj.material.colorWrite !== false) {
				originalMaterials.set(obj, obj.material);
				obj.material = depthMaterial;
			}
		});

		objects.forEach(obj => {
			originalMaterials.set(obj, obj.material);
			obj.material = idMaterials.get(obj.uuid);
		});

		renderer.render(scene, camera);

		originalMaterials.forEach((mat, obj) => {
			obj.material = mat;
		});

		renderer.setClearColor(prevClearColor, prevClearAlpha);
		renderer.setRenderTarget(prevTarget);
	};

	const updateOutlineShader = (objectsChanged) => {
		const maxId = Math.max(...Array.from(trackedObjects.values()).map(t => t.id), 1);
		const lutSize = maxId + 1;

		if (cachedShader && cachedLUTSize === lutSize && !needsShaderUpdate && !objectsChanged) {
			cachedShader.uniforms.tId.value = idTarget.texture;
			cachedShader.uniforms.resolution.value.set(idTarget.width, idTarget.height);
			return cachedShader;
		}

		if (cachedShader && cachedLUTSize === lutSize && (needsShaderUpdate || objectsChanged)) {
			updateLUTs(cachedShader.uniforms.tColorLUT.value, cachedShader.uniforms.tParamsLUT.value);
			cachedShader.uniforms.tId.value = idTarget.texture;
			cachedShader.uniforms.resolution.value.set(idTarget.width, idTarget.height);
			needsShaderUpdate = false;
			return cachedShader;
		}

		const colorData = new Float32Array(lutSize * 4);
		const paramsData = new Float32Array(lutSize * 4);

		populateLUTData(colorData, paramsData);

		const colorLUT = new THREE.DataTexture(colorData, lutSize, 1, THREE.RGBAFormat, THREE.FloatType);
		colorLUT.minFilter = colorLUT.magFilter = THREE.NearestFilter;
		colorLUT.needsUpdate = true;

		const paramsLUT = new THREE.DataTexture(paramsData, lutSize, 1, THREE.RGBAFormat, THREE.FloatType);
		paramsLUT.minFilter = paramsLUT.magFilter = THREE.NearestFilter;
		paramsLUT.needsUpdate = true;

		if (cachedShader) {
			cachedShader.uniforms.tColorLUT.value?.dispose();
			cachedShader.uniforms.tParamsLUT.value?.dispose();

			cachedShader.uniforms.tColorLUT.value = colorLUT;
			cachedShader.uniforms.tParamsLUT.value = paramsLUT;
			cachedShader.uniforms.tId.value = idTarget.texture;
			cachedShader.uniforms.resolution.value.set(idTarget.width, idTarget.height);
			cachedShader.uniforms.lutSize.value = lutSize;

			cachedLUTSize = lutSize;
			needsShaderUpdate = false;
			return cachedShader;
		}

		cachedShader = new THREE.ShaderMaterial({
			transparent: true,
			depthTest: false,
			depthWrite: false,
			uniforms: {
				tId: { value: idTarget.texture },
				tColorLUT: { value: colorLUT },
				tParamsLUT: { value: paramsLUT },
				resolution: { value: new THREE.Vector2(idTarget.width, idTarget.height) },
				lutSize: { value: lutSize }
			},
			vertexShader: `
				varying vec2 vUv;
				void main() {
					vUv = uv;
					gl_Position = vec4(position.xy, 0.0, 1.0);
				}
			`,
			fragmentShader: `
				precision highp float;
				uniform sampler2D tId;
				uniform sampler2D tColorLUT;
				uniform sampler2D tParamsLUT;
				uniform vec2 resolution;
				uniform int lutSize;
				varying vec2 vUv;
				
				float decodeId(vec3 rgb) {
					vec3 q = floor(rgb * 255.0 + 0.5);
					return q.r * 65536.0 + q.g * 256.0 + q.b;
				}
				
				vec4 getColor(float id) {
					if (id < 0.5 || id >= float(lutSize)) return vec4(0.0);
					float u = (id + 0.5) / float(lutSize);
					return texture2D(tColorLUT, vec2(u, 0.5));
				}
				
				vec4 getParams(float id) {
					if (id < 0.5 || id >= float(lutSize)) return vec4(0.0);
					float u = (id + 0.5) / float(lutSize);
					return texture2D(tParamsLUT, vec2(u, 0.5));
				}
				
				void main() {
					vec2 texel = 1.0 / resolution;
					vec3 centerRgb = texture2D(tId, vUv).rgb;
					float centerId = decodeId(centerRgb);
					
					if (centerId < 0.5) {
						discard;
					}
					
					vec4 params = getParams(centerId);
					float lineWidth = params.x;
					float opacity = params.y;
					
					if (opacity < 0.01) {
						discard;
					}
					
					float maxDist = ceil(lineWidth * 0.5) + 1.0;
					bool isEdge = false;
					float minDist = 999.0;
					
					vec2 offsets[8];
					offsets[0] = vec2(1.0, 0.0);
					offsets[1] = vec2(-1.0, 0.0);
					offsets[2] = vec2(0.0, 1.0);
					offsets[3] = vec2(0.0, -1.0);
					offsets[4] = vec2(0.707, 0.707);
					offsets[5] = vec2(-0.707, 0.707);
					offsets[6] = vec2(0.707, -0.707);
					offsets[7] = vec2(-0.707, -0.707);
					
					for (float ring = 1.0; ring <= maxDist; ring += 1.0) {
						for (int i = 0; i < 8; i++) {
							vec2 sampleUv = vUv + offsets[i] * texel * ring;
							float sampleId = decodeId(texture2D(tId, sampleUv).rgb);
							
							if (abs(sampleId - centerId) > 0.5) {
								isEdge = true;
								minDist = min(minDist, ring);
							}
						}
						if (isEdge && ring > minDist + 1.0) break;
					}
					
					if (!isEdge) {
						discard;
					}
					
					// Anti-aliasing
					float halfWidth = lineWidth * 0.5;
					float feather = 1.0;
					float dist = minDist;
					
					if (dist > halfWidth + feather) {
						discard;
					}
					
					float alpha = opacity * (1.0 - smoothstep(halfWidth - feather, halfWidth + feather, dist));
					vec4 color = getColor(centerId);
					gl_FragColor = vec4(color.rgb, alpha);
				}
			`
		});

		cachedLUTSize = lutSize;
		needsShaderUpdate = false;
		return cachedShader;
	};

	const populateLUTData = (colorData, paramsData) => {
		trackedObjects.forEach(tracked => {
			const idx = tracked.id;
			const col = new THREE.Color(tracked.color);

			colorData[idx * 4] = col.r;
			colorData[idx * 4 + 1] = col.g;
			colorData[idx * 4 + 2] = col.b;
			colorData[idx * 4 + 3] = 1.0;

			paramsData[idx * 4] = tracked.width * dpr * ss;
			paramsData[idx * 4 + 1] = tracked.opacity;
		});
	};

	/**
	 * Update only LUTs without recreating the shader
	 */
	const updateLUTs = (colorLUT, paramsLUT) => {
		const colorData = colorLUT.image.data;
		const paramsData = paramsLUT.image.data;

		colorData.fill(0);
		paramsData.fill(0);

		populateLUTData(colorData, paramsData);

		colorLUT.needsUpdate = true;
		paramsLUT.needsUpdate = true;
	};

	let outlineQuad = null;
	const outlineScene = new THREE.Scene();

	const renderOutlines = (shader) => {
		const prevTarget = renderer.getRenderTarget();
		const prevClearColor = renderer.getClearColor(new THREE.Color());
		const prevClearAlpha = renderer.getClearAlpha();

		renderer.setRenderTarget(outlineTarget);
		renderer.setClearColor(0x000000, 0);
		renderer.clear(true, true, true);

		if (!outlineQuad) {
			outlineQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), shader);
			outlineScene.add(outlineQuad);
		} else {
			outlineQuad.material = shader;
		}

		renderer.render(outlineScene, fsCamera);

		renderer.setClearColor(prevClearColor, prevClearAlpha);
		renderer.setRenderTarget(prevTarget);
	};

	const update = () => {
		const startTime = performance.now();

		ensureRenderTargets();
		const { objects, changed } = collectObjects();

		if (objects.length === 0) {
			if (outlineTarget) {
				const prevTarget = renderer.getRenderTarget();
				renderer.setRenderTarget(outlineTarget);
				renderer.setClearColor(0x000000, 0);
				renderer.clear(true, true, true);
				renderer.setRenderTarget(prevTarget);
			}
			lastComputedPaths = [];
			return { elapsed: 0, paths: [] };
		}

		const pathComputeStart = performance.now();
		const paths = computeEdgePaths(objects);
		const pathComputeTime = performance.now() - pathComputeStart;

		lastComputedPaths = paths;

		renderIdMask(objects);

		const shader = updateOutlineShader(changed);

		renderOutlines(shader);

		const elapsed = performance.now() - startTime;

		if (elapsed > 100) {
			console.warn(`Outline update: ${elapsed.toFixed(1)}ms (paths: ${pathComputeTime.toFixed(1)}ms)`);
		}

		return {
			elapsed,
			paths,
			pathComputeTime,
			totalEdges: paths.reduce((sum, p) => sum + p.edgeCount, 0)
		};
	};

	const render = () => {
		if (!outlineTarget) return;

		const prevAutoClear = renderer.autoClear;
		renderer.autoClear = false;

		fsQuad.material.map = outlineTarget.texture;
		renderer.render(fsScene, fsCamera);

		renderer.autoClear = prevAutoClear;
	};

	const dispose = () => {
		idTarget?.dispose();
		outlineTarget?.dispose();

		idMaterials.forEach(mat => mat.dispose());
		idMaterials.clear();

		depthMaterial.dispose();
		fsQuad.geometry.dispose();
		fsQuad.material.dispose();

		if (cachedShader) {
			cachedShader.uniforms.tColorLUT.value?.dispose();
			cachedShader.uniforms.tParamsLUT.value?.dispose();
			cachedShader.dispose();
			cachedShader = null;
		}

		if (outlineQuad) {
			outlineQuad.geometry.dispose();
			outlineQuad = null;
		}

		trackedObjects.clear();
		pathsCache.clear();
		lastComputedPaths = [];
	};

	const setOutlineParams = (params) => {
		if (params.width !== undefined || params.color !== undefined || params.opacity !== undefined) {
			let changed = false;
			trackedObjects.forEach(tracked => {
				if (params.width !== undefined && tracked.width !== params.width) {
					tracked.width = params.width;
					changed = true;
				}
				if (params.color !== undefined && tracked.color !== params.color) {
					tracked.color = params.color;
					changed = true;
				}
				if (params.opacity !== undefined && tracked.opacity !== params.opacity) {
					tracked.opacity = params.opacity;
					changed = true;
				}
			});

			if (changed) {
				needsShaderUpdate = true;
			}
		}
	};

	const getPaths = () => {
		return lastComputedPaths;
	};

	return {
		update,
		render,
		dispose,
		setOutlineParams,
		getPaths
	};
};

