use serde_json::{Map, Value};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

const MAX_EXECUTOR_TOOL_NAMES: usize = 32;
const MAX_RECOVERABLE_READ_FAILURES: usize = 16;
const MAX_RECOVERABLE_CHECK_FAILURES: usize = 8;
const MAX_RECOVERABLE_MUTATION_FAILURES: usize = 8;

const ADDITIVE_FIELDS: &[&str] = &[
    "failedReadCallFingerprints",
    "recoveredReadCallFingerprints",
    "failedCheckCallFingerprints",
    "recoveredCheckCallFingerprints",
    "failedToolCallFingerprints",
    "failedMutationCallFingerprints",
    "recoveredMutationCallFingerprints",
    "boundedCheckRecoveryAuthorized",
    "suppressedRepeatCount",
];

fn is_sha256_hex(s: &str) -> bool {
    s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn is_valid_tool_name(s: &str) -> bool {
    if s.is_empty() || s.len() > 64 {
        return false;
    }
    let mut chars = s.chars();
    match chars.next() {
        Some(c) if c.is_ascii_alphabetic() => (),
        _ => return false,
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub fn normalize_execution_evidence(value: &Value) -> Result<Value, String> {
    let obj = value
        .as_object()
        .ok_or_else(|| "executionEvidence must be an object".to_string())?;

    let attempted_count = obj
        .get("attemptedCount")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "executionEvidence.attemptedCount is required".to_string())?;
    if attempted_count < 0 {
        return Err("executionEvidence.attemptedCount must be >= 0".to_string());
    }

    let successful_count = obj
        .get("successfulCount")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "executionEvidence.successfulCount is required".to_string())?;
    if successful_count < 0 {
        return Err("executionEvidence.successfulCount must be >= 0".to_string());
    }

    let failed_count = obj
        .get("failedCount")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "executionEvidence.failedCount is required".to_string())?;
    if failed_count < 0 {
        return Err("executionEvidence.failedCount must be >= 0".to_string());
    }

    let allowed_tool_violation_count = obj
        .get("allowedToolViolationCount")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| "executionEvidence.allowedToolViolationCount is required".to_string())?;
    if allowed_tool_violation_count < 0 {
        return Err("executionEvidence.allowedToolViolationCount must be >= 0".to_string());
    }

    let suppressed_repeat_count = match obj.get("suppressedRepeatCount") {
        Some(v) => {
            let n = v
                .as_i64()
                .ok_or_else(|| "executionEvidence.suppressedRepeatCount is invalid".to_string())?;
            if n < 0 {
                return Err("executionEvidence.suppressedRepeatCount is invalid".to_string());
            }
            Some(n)
        }
        None => None,
    };

    let mut out = Map::new();
    out.insert("attemptedCount".to_string(), Value::from(attempted_count));
    out.insert("successfulCount".to_string(), Value::from(successful_count));
    out.insert("failedCount".to_string(), Value::from(failed_count));
    out.insert(
        "allowedToolViolationCount".to_string(),
        Value::from(allowed_tool_violation_count),
    );

    for key in &[
        "approvalBlockedCount",
        "approvalUnavailableCount",
        "approvalDeniedCount",
        "approvalExpiredCount",
        "approvalInvalidCount",
    ] {
        if let Some(v) = obj.get(*key) {
            let n = v
                .as_i64()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?;
            if n < 0 {
                return Err(format!("executionEvidence.{} is invalid", key));
            }
            out.insert(key.to_string(), Value::from(n));
        }
    }

    if let Some(n) = suppressed_repeat_count {
        out.insert("suppressedRepeatCount".to_string(), Value::from(n));
    }

    // toolNames
    let tool_names_val = obj
        .get("toolNames")
        .ok_or_else(|| "executionEvidence.toolNames is required".to_string())?;
    let tool_names_arr = tool_names_val
        .as_array()
        .ok_or_else(|| "executionEvidence.toolNames is invalid".to_string())?;
    if tool_names_arr.len() > MAX_EXECUTOR_TOOL_NAMES {
        return Err("executionEvidence.toolNames is invalid".to_string());
    }
    let mut tool_names: Vec<String> = Vec::new();
    let mut tool_names_set = HashSet::new();
    for t in tool_names_arr {
        let s = t
            .as_str()
            .ok_or_else(|| "executionEvidence.toolNames contains non-string".to_string())?;
        if !is_valid_tool_name(s) {
            return Err("executionEvidence.toolNames contains invalid tool name".to_string());
        }
        if tool_names_set.insert(s.to_string()) {
            tool_names.push(s.to_string());
        }
    }
    out.insert(
        "toolNames".to_string(),
        Value::Array(tool_names.into_iter().map(Value::String).collect()),
    );

    // provider, model, tierId, tierName
    for key in &["provider", "model", "tierId", "tierName"] {
        if let Some(v) = obj.get(*key) {
            let s = v
                .as_str()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?;
            if s.is_empty() || s.len() > 128 {
                return Err(format!("executionEvidence.{} is invalid length", key));
            }
            out.insert(key.to_string(), Value::String(s.to_string()));
        }
    }

    // disallowedToolNames
    let disallowed_arr = match obj.get("disallowedToolNames") {
        Some(v) => v
            .as_array()
            .ok_or_else(|| "executionEvidence.disallowedToolNames is invalid".to_string())?,
        None => &Vec::new(),
    };
    if disallowed_arr.len() > MAX_EXECUTOR_TOOL_NAMES {
        return Err("executionEvidence.disallowedToolNames is invalid".to_string());
    }
    let mut disallowed_names: Vec<String> = Vec::new();
    let mut disallowed_set = HashSet::new();
    for t in disallowed_arr {
        let s = t
            .as_str()
            .ok_or_else(|| "executionEvidence.disallowedToolNames contains non-string".to_string())?;
        if !is_valid_tool_name(s) {
            return Err("executionEvidence.disallowedToolNames is invalid".to_string());
        }
        if disallowed_set.insert(s.to_string()) {
            disallowed_names.push(s.to_string());
        }
    }
    out.insert(
        "disallowedToolNames".to_string(),
        Value::Array(disallowed_names.into_iter().map(Value::String).collect()),
    );

    // read fingerprints (deduped, must not contain duplicates originally)
    for key in &["failedReadCallFingerprints", "recoveredReadCallFingerprints"] {
        let arr = match obj.get(*key) {
            Some(v) => v
                .as_array()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?,
            None => &Vec::new(),
        };
        if arr.len() > MAX_RECOVERABLE_READ_FAILURES {
            return Err(format!("executionEvidence.{} is invalid", key));
        }
        let mut set = HashSet::new();
        let mut list = Vec::new();
        for item in arr {
            let s = item
                .as_str()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?;
            if !is_sha256_hex(s) {
                return Err(format!("executionEvidence.{} is invalid", key));
            }
            if !set.insert(s.to_string()) {
                return Err(format!("executionEvidence.{} contains duplicates", key));
            }
            list.push(Value::String(s.to_string()));
        }
        out.insert(key.to_string(), Value::Array(list));
    }

    // check fingerprints (preserves duplicates/order)
    for key in &[
        "failedCheckCallFingerprints",
        "recoveredCheckCallFingerprints",
    ] {
        let arr = match obj.get(*key) {
            Some(v) => v
                .as_array()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?,
            None => &Vec::new(),
        };
        if arr.len() > MAX_RECOVERABLE_CHECK_FAILURES {
            return Err(format!("executionEvidence.{} is invalid", key));
        }
        let mut list = Vec::new();
        for item in arr {
            let s = item
                .as_str()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?;
            if !is_sha256_hex(s) {
                return Err(format!("executionEvidence.{} is invalid", key));
            }
            list.push(Value::String(s.to_string()));
        }
        out.insert(key.to_string(), Value::Array(list));
    }

    // mutation fingerprints (deduped, must not contain duplicates originally)
    for key in &[
        "failedMutationCallFingerprints",
        "recoveredMutationCallFingerprints",
    ] {
        let arr = match obj.get(*key) {
            Some(v) => v
                .as_array()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?,
            None => &Vec::new(),
        };
        if arr.len() > MAX_RECOVERABLE_MUTATION_FAILURES {
            return Err(format!("executionEvidence.{} is invalid", key));
        }
        let mut set = HashSet::new();
        let mut list = Vec::new();
        for item in arr {
            let s = item
                .as_str()
                .ok_or_else(|| format!("executionEvidence.{} is invalid", key))?;
            if !is_sha256_hex(s) {
                return Err(format!("executionEvidence.{} is invalid", key));
            }
            if !set.insert(s.to_string()) {
                return Err(format!("executionEvidence.{} contains duplicates", key));
            }
            list.push(Value::String(s.to_string()));
        }
        out.insert(key.to_string(), Value::Array(list));
    }

    // failedToolCallFingerprints (preserves duplicates)
    let failed_tools_arr = match obj.get("failedToolCallFingerprints") {
        Some(v) => v
            .as_array()
            .ok_or_else(|| "executionEvidence.failedToolCallFingerprints is invalid".to_string())?,
        None => &Vec::new(),
    };
    if failed_tools_arr.len() > MAX_EXECUTOR_TOOL_NAMES {
        return Err("executionEvidence.failedToolCallFingerprints is invalid".to_string());
    }
    let mut failed_tools = Vec::new();
    for item in failed_tools_arr {
        let s = item
            .as_str()
            .ok_or_else(|| "executionEvidence.failedToolCallFingerprints is invalid".to_string())?;
        if !is_sha256_hex(s) {
            return Err("executionEvidence.failedToolCallFingerprints is invalid".to_string());
        }
        failed_tools.push(Value::String(s.to_string()));
    }
    out.insert(
        "failedToolCallFingerprints".to_string(),
        Value::Array(failed_tools),
    );

    if let Some(v) = obj.get("boundedCheckRecoveryAuthorized") {
        let b = v
            .as_bool()
            .ok_or_else(|| "executionEvidence.boundedCheckRecoveryAuthorized is invalid".to_string())?;
        out.insert("boundedCheckRecoveryAuthorized".to_string(), Value::Bool(b));
    }

    Ok(Value::Object(out))
}

pub fn is_normalized_stored_execution_evidence(value: &Value) -> bool {
    if value.is_null() {
        return true;
    }
    let normalized = match normalize_execution_evidence(value) {
        Ok(v) => v,
        Err(_) => return false,
    };
    if &normalized == value {
        return true;
    }
    let orig_obj = match value.as_object() {
        Some(o) => o,
        None => return false,
    };

    let mut legacy_normalized = match normalized.as_object() {
        Some(o) => o.clone(),
        None => return false,
    };

    for &key in ADDITIVE_FIELDS {
        if !orig_obj.contains_key(key) {
            legacy_normalized.remove(key);
        }
    }

    Value::Object(legacy_normalized) == *value
}

pub struct AuditReport {
    pub total_tasks: usize,
    pub total_evidence_checked: usize,
    pub valid_evidence: usize,
    pub legacy_omitted_mutation_fields: usize,
    pub legacy_omitted_other_fields: usize,
    pub invalid_evidence: Vec<String>,
}

pub fn audit_registry(index_path: &Path) -> io::Result<AuditReport> {
    let content = fs::read_to_string(index_path)?;
    let root: Value = serde_json::from_str(&content)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

    let tasks = root
        .get("tasks")
        .and_then(|v| v.as_array())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing tasks array"))?;

    let mut report = AuditReport {
        total_tasks: tasks.len(),
        total_evidence_checked: 0,
        valid_evidence: 0,
        legacy_omitted_mutation_fields: 0,
        legacy_omitted_other_fields: 0,
        invalid_evidence: Vec::new(),
    };

    for task in tasks {
        let task_key = task
            .get("taskKey")
            .and_then(|v| v.as_str())
            .unwrap_or("unknown");
        let empty_vec = Vec::new();
        let progress = task
            .get("executionProgress")
            .and_then(|v| v.as_array())
            .unwrap_or(&empty_vec);

        for (item_idx, item) in progress.iter().enumerate() {
            let plan_id = item
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| item.get("planId").and_then(|v| v.as_str()).unwrap_or("?"));

            if let Some(ev) = item.get("executionEvidence") {
                report.total_evidence_checked += 1;
                if is_normalized_stored_execution_evidence(ev) {
                    report.valid_evidence += 1;
                    if let Some(ev_obj) = ev.as_object() {
                        if !ev_obj.contains_key("failedMutationCallFingerprints")
                            || !ev_obj.contains_key("recoveredMutationCallFingerprints")
                        {
                            report.legacy_omitted_mutation_fields += 1;
                        }
                    }
                } else {
                    report.invalid_evidence.push(format!(
                        "Task {} item[{}] ({}): unnormalized executionEvidence",
                        task_key, item_idx, plan_id
                    ));
                }
            }

            let history = item
                .get("history")
                .and_then(|v| v.as_array())
                .unwrap_or(&empty_vec);
            for (h_idx, entry) in history.iter().enumerate() {
                if let Some(ev) = entry.get("executionEvidence") {
                    report.total_evidence_checked += 1;
                    if is_normalized_stored_execution_evidence(ev) {
                        report.valid_evidence += 1;
                        if let Some(ev_obj) = ev.as_object() {
                            if !ev_obj.contains_key("failedMutationCallFingerprints")
                                || !ev_obj.contains_key("recoveredMutationCallFingerprints")
                            {
                                report.legacy_omitted_mutation_fields += 1;
                            }
                        }
                    } else {
                        report.invalid_evidence.push(format!(
                            "Task {} item[{}] history[{}]: unnormalized executionEvidence",
                            task_key, item_idx, h_idx
                        ));
                    }
                }
            }
        }
    }

    Ok(report)
}

pub fn repair_registry(index_path: &Path) -> io::Result<(usize, usize)> {
    let content = fs::read_to_string(index_path)?;
    let mut root: Value = serde_json::from_str(&content)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;

    let tasks = root
        .get_mut("tasks")
        .and_then(|v| v.as_array_mut())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing tasks array"))?;

    let mut upgraded_count = 0;
    let mut total_count = 0;

    for task in tasks {
        let progress = match task.get_mut("executionProgress").and_then(|v| v.as_array_mut()) {
            Some(p) => p,
            None => continue,
        };

        for item in progress.iter_mut() {
            if let Some(ev) = item.get_mut("executionEvidence") {
                total_count += 1;
                if let Ok(normalized) = normalize_execution_evidence(ev) {
                    if *ev != normalized {
                        *ev = normalized;
                        upgraded_count += 1;
                    }
                }
            }

            if let Some(history) = item.get_mut("history").and_then(|v| v.as_array_mut()) {
                for entry in history.iter_mut() {
                    if let Some(ev) = entry.get_mut("executionEvidence") {
                        total_count += 1;
                        if let Ok(normalized) = normalize_execution_evidence(ev) {
                            if *ev != normalized {
                                *ev = normalized;
                                upgraded_count += 1;
                            }
                        }
                    }
                }
            }
        }
    }

    if upgraded_count > 0 {
        // Backup
        let bak_path = index_path.with_extension("json.bak");
        fs::copy(index_path, &bak_path)?;

        // Atomic write
        let tmp_path = index_path.with_extension("json.tmp");
        let serialized = serde_json::to_string_pretty(&root)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        fs::write(&tmp_path, serialized)?;
        fs::rename(&tmp_path, index_path)?;
    }

    Ok((total_count, upgraded_count))
}

fn main() {
    let args: Vec<String> = env::args().collect();
    let command = args.get(1).map(|s| s.as_str()).unwrap_or("check");

    let default_path = dirs_home().join(".my-codex/task-registry/index.json");
    let target_path = args
        .get(2)
        .map(PathBuf::from)
        .unwrap_or(default_path);

    match command {
        "check" | "audit" => {
            println!("🔍 Auditing TaskRegistry index at: {}", target_path.display());
            match audit_registry(&target_path) {
                Ok(report) => {
                    println!("==================================================");
                    println!("Total tasks registered: {}", report.total_tasks);
                    println!("Total evidence records: {}", report.total_evidence_checked);
                    println!("Valid normalized/legacy: {}", report.valid_evidence);
                    println!(
                        "Legacy records without mutation fields: {}",
                        report.legacy_omitted_mutation_fields
                    );
                    if report.invalid_evidence.is_empty() {
                        println!("✅ All executionEvidence records satisfy normalization contracts!");
                        std::process::exit(0);
                    } else {
                        println!("❌ Found {} unnormalized evidence records:", report.invalid_evidence.len());
                        for err in &report.invalid_evidence {
                            println!("  - {}", err);
                        }
                        std::process::exit(1);
                    }
                }
                Err(e) => {
                    eprintln!("❌ Failed to audit registry: {}", e);
                    std::process::exit(2);
                }
            }
        }
        "repair" | "normalize" => {
            println!("🔧 Repairing/normalizing TaskRegistry at: {}", target_path.display());
            match repair_registry(&target_path) {
                Ok((total, upgraded)) => {
                    println!("==================================================");
                    println!("Total evidence records: {}", total);
                    println!("Upgraded to canonical schema: {}", upgraded);
                    println!("✅ Repair completed successfully!");
                }
                Err(e) => {
                    eprintln!("❌ Failed to repair registry: {}", e);
                    std::process::exit(2);
                }
            }
        }
        "verify-stdin" => {
            let mut buffer = String::new();
            if let Err(e) = io::stdin().read_to_string(&mut buffer) {
                eprintln!("Failed to read stdin: {}", e);
                std::process::exit(2);
            }
            match serde_json::from_str::<Value>(&buffer) {
                Ok(val) => {
                    if is_normalized_stored_execution_evidence(&val) {
                        println!("VALID");
                        std::process::exit(0);
                    } else {
                        println!("INVALID");
                        std::process::exit(1);
                    }
                }
                Err(e) => {
                    eprintln!("JSON parse error: {}", e);
                    std::process::exit(2);
                }
            }
        }
        _ => {
            eprintln!("Usage: task-evidence-guard [check|repair|verify-stdin] [path/to/index.json]");
            std::process::exit(1);
        }
    }
}

fn dirs_home() -> PathBuf {
    env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("."))
}
