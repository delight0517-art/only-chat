#!/usr/bin/env python3
"""App Store Connect 실시간 릴리스 사전 진단 스크립트."""
import json
import os
import sys
from pathlib import Path
from pathlib import Path

sys.path.insert(0, str(Path.home() / 'appDev/devtool/deletefix-cli'))

def main():
    app_id = sys.argv[1] if len(sys.argv) > 1 else "6774095537"
    # Suppress unwanted stdout from asc_common
    import io
    old_stdout = sys.stdout
    sys.stdout = io.StringIO()
    try:
        from asc_common import load_env, asc
        load_env()
        res = asc("GET", "/builds", params={"filter[app]": app_id, "sort": "-uploadedDate", "limit": 5})
        ver_res = asc("GET", f"/apps/{app_id}/appStoreVersions", params={"limit": 3})
    finally:
        sys.stdout = old_stdout
    if res.status_code == 403:
        try:
            body = res.json()
            errors = body.get("errors", [])
            code = errors[0].get("code", "") if errors else ""
        except Exception:
            code = "FORBIDDEN"

        if "REQUIRED_AGREEMENTS" in code:
            print(json.dumps({
                "ok": False,
                "state": "agreement_expired",
                "appId": app_id,
                "statusCode": 403,
                "errorCode": code,
                "actionUrl": "https://appstoreconnect.apple.com/business",
                "actionRequired": "Apple Developer Program 필수 계약/약관(Agreements, Tax, and Banking) 서명이 만료되어 출시 파이프라인이 차단되었습니다. App Store Connect의 Business 메뉴에서 계약을 서명하세요.",
                "invalidateLocalCache": True
            }, ensure_ascii=False))
            return
        else:
            print(json.dumps({
                "ok": False,
                "state": "forbidden",
                "appId": app_id,
                "statusCode": 403,
                "errorCode": code,
                "actionRequired": f"ASC 접근이 거부되었습니다 ({code}). 권한을 확인하세요."
            }, ensure_ascii=False))
            return

    if res.status_code == 200:
        data = res.json().get("data", [])
        builds = []
        for b in data:
            attrs = b.get("attributes", {})
            builds.append({
                "id": b.get("id"),
                "version": attrs.get("version"),
                "processingState": attrs.get("processingState"),
                "uploadedDate": attrs.get("uploadedDate")
            })
        versions = []
        if ver_res.status_code == 200:
            for v in ver_res.json().get("data", []):
                v_attrs = v.get("attributes", {})
                versions.append({
                    "id": v.get("id"),
                    "versionString": v_attrs.get("versionString"),
                    "appStoreState": v_attrs.get("appStoreState"),
                    "platform": v_attrs.get("platform"),
                    "releaseType": v_attrs.get("releaseType")
                })
        print(json.dumps({
            "ok": True,
            "state": "connected",
            "appId": app_id,
            "statusCode": 200,
            "latestVersions": versions,
            "builds": builds,
            "actionRequired": None
        }, ensure_ascii=False))
        return

    print(json.dumps({
        "ok": False,
        "state": "http_error",
        "appId": app_id,
        "statusCode": res.status_code,
        "error": res.text[:200]
    }, ensure_ascii=False))

if __name__ == "__main__":
    main()
