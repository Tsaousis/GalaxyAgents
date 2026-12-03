use naga::back::msl;
use naga::proc::{BoundsCheckPolicies, BoundsCheckPolicy};
use naga::valid::{Capabilities, ValidationFlags, Validator};
use naga::{AddressSpace, ArraySize, ResourceBinding, Scalar, ScalarKind, ShaderStage, StorageAccess, TypeInner};
use std::collections::BTreeMap;
use std::io::Read;

fn is_u32(module: &naga::Module, ty: naga::Handle<naga::Type>) -> bool {
    matches!(module.types[ty].inner, TypeInner::Scalar(Scalar { kind: ScalarKind::Uint, width: 4 }))
}

fn check_interface(module: &naga::Module) -> Result<(), String> {
    let mut problems: Vec<String> = Vec::new();
    if !module.overrides.is_empty() {
        problems.push("`override` declarations are not supported; use `const` instead".into());
    }
    let mains: Vec<&naga::EntryPoint> = module.entry_points.iter().filter(|e| e.name == "main").collect();
    match mains.first() {
        None => problems.push("missing entry point: declare `@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) gid: vec3<u32>)`".into()),
        Some(ep) => {
            if ep.stage != ShaderStage::Compute {
                problems.push("entry point `main` must be a `@compute` function".into());
            }
            if ep.workgroup_size != [64, 1, 1] {
                problems.push(format!(
                    "entry point `main` must use `@workgroup_size(64)`, found ({}, {}, {})",
                    ep.workgroup_size[0], ep.workgroup_size[1], ep.workgroup_size[2]
                ));
            }
        }
    }
    let others: Vec<String> = module.entry_points.iter().filter(|e| e.name != "main").map(|e| e.name.clone()).collect();
    if !others.is_empty() {
        problems.push(format!("only one entry point named `main` is allowed, also found: {}", others.join(", ")));
    }
    let mut has_params = false;
    let mut has_out = false;
    for (_, var) in module.global_variables.iter() {
        let name = var.name.clone().unwrap_or_else(|| "<unnamed>".into());
        let Some(binding) = &var.binding else { continue };
        match (binding.group, binding.binding) {
            (0, 0) => {
                has_params = true;
                let space_ok = matches!(var.space, AddressSpace::Uniform)
                    || matches!(var.space, AddressSpace::Storage { access } if access == StorageAccess::LOAD);
                if !space_ok {
                    problems.push(format!("`{name}` at @group(0) @binding(0) must be `var<uniform> params: Params`"));
                }
                let shape_ok = match &module.types[var.ty].inner {
                    TypeInner::Struct { members, .. } => {
                        members.len() == 1
                            && matches!(module.types[members[0].ty].inner,
                                TypeInner::Array { base, size: ArraySize::Constant(len), .. } if len.get() == 16 && is_u32(module, base))
                    }
                    _ => false,
                };
                if !shape_ok {
                    problems.push(format!(
                        "`{name}` at @group(0) @binding(0) must have type `Params` declared as `struct Params {{ v: array<u32, 16> }}`"
                    ));
                }
            }
            (0, 1) => {
                has_out = true;
                let space_ok = matches!(var.space, AddressSpace::Storage { access } if access == StorageAccess::LOAD | StorageAccess::STORE);
                if !space_ok {
                    problems.push(format!("`{name}` at @group(0) @binding(1) must be `var<storage, read_write> out: array<u32>`"));
                }
                let shape_ok = matches!(module.types[var.ty].inner,
                    TypeInner::Array { base, size: ArraySize::Dynamic, .. } if is_u32(module, base));
                if !shape_ok {
                    problems.push(format!("`{name}` at @group(0) @binding(1) must have type `array<u32>` (runtime-sized)"));
                }
            }
            (g, b) => problems.push(format!(
                "unexpected resource `{name}` at @group({g}) @binding({b}); only @group(0) @binding(0) params and @group(0) @binding(1) out exist"
            )),
        }
    }
    if !has_params {
        problems.push("missing binding: `@group(0) @binding(0) var<uniform> params: Params;` with `struct Params { v: array<u32, 16> }`".into());
    }
    if !has_out {
        problems.push("missing binding: `@group(0) @binding(1) var<storage, read_write> out: array<u32>;`".into());
    }
    if problems.is_empty() {
        Ok(())
    } else {
        Err(problems.join("\n"))
    }
}

fn translate(source: &str) -> Result<(String, String), String> {
    let module = naga::front::wgsl::parse_str(source).map_err(|e| format!("WGSL parse error:\n{}", e.emit_to_string(source)))?;
    check_interface(&module).map_err(|e| format!("kernel interface error:\n{e}"))?;
    let mut validator = Validator::new(ValidationFlags::all(), Capabilities::empty());
    let info = validator
        .validate(&module)
        .map_err(|e| format!("WGSL validation error:\n{}", e.emit_to_string(source)))?;
    let mut resources = BTreeMap::new();
    resources.insert(
        ResourceBinding { group: 0, binding: 0 },
        msl::BindTarget { buffer: Some(0), mutable: false, ..Default::default() },
    );
    resources.insert(
        ResourceBinding { group: 0, binding: 1 },
        msl::BindTarget { buffer: Some(1), mutable: true, ..Default::default() },
    );
    let mut per_entry_point_map = BTreeMap::new();
    per_entry_point_map.insert(
        "main".to_string(),
        msl::EntryPointResources { resources, sizes_buffer: Some(2), ..Default::default() },
    );
    let options = msl::Options {
        lang_version: (2, 4),
        per_entry_point_map,
        fake_missing_bindings: false,
        bounds_check_policies: BoundsCheckPolicies {
            index: BoundsCheckPolicy::ReadZeroSkipWrite,
            buffer: BoundsCheckPolicy::ReadZeroSkipWrite,
            ..Default::default()
        },
        zero_initialize_workgroup_memory: true,
        force_loop_bounding: true,
        ..Default::default()
    };
    let pipeline_options = msl::PipelineOptions::default();
    let (msl_source, translation) = msl::write_string(&module, &info, &options, &pipeline_options)
        .map_err(|e| format!("Metal translation error: {e}"))?;
    let entry = match translation.entry_point_names.into_iter().next() {
        Some(Ok(name)) => name,
        Some(Err(e)) => return Err(format!("Metal translation error: {e}")),
        None => return Err("Metal translation error: no entry point".into()),
    };
    Ok((msl_source, entry))
}

fn main() {
    let mut source = String::new();
    if let Err(e) = std::io::stdin().read_to_string(&mut source) {
        println!("{}", serde_json::json!({ "ok": false, "error": format!("cannot read kernel source: {e}") }));
        return;
    }
    let outcome = std::panic::catch_unwind(|| translate(&source));
    let reply = match outcome {
        Ok(Ok((msl_source, entry))) => serde_json::json!({ "ok": true, "msl": msl_source, "entry": entry }),
        Ok(Err(error)) => serde_json::json!({ "ok": false, "error": error }),
        Err(_) => serde_json::json!({ "ok": false, "error": "translator crashed on this kernel; simplify it" }),
    };
    println!("{reply}");
}
