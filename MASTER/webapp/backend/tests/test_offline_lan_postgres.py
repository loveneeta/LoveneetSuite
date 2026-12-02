"""
End-to-End Acceptance Tests for Offline LAN Auth, RBAC, Lockout, Storage, Idempotency & Static Serving
"""

from __future__ import annotations

import http.cookiejar
import json
import os
import shutil
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

_TEST_TMP = tempfile.TemporaryDirectory(prefix="loveneet_lan_e2e_")
os.environ["LOVENEET_AUTH_DB"] = str(Path(_TEST_TMP.name) / "lan-e2e.db")
os.environ["LOVENEET_AUTH_SECRET"] = "lan-offline-e2e-test-secret-key-at-least-32-chars"
os.environ["LOVENEET_DATA_DIR"] = str(Path(_TEST_TMP.name) / "LoveneetSuite_Data")
os.environ["LOVENEET_BACKUP_DIR"] = str(Path(_TEST_TMP.name) / "LoveneetSuite_Data" / "Backups")
os.environ["SUPERADMIN_SETUP_KEY"] = "setup-key-offline-test"
os.environ["ALLOW_ALL_CORS"] = "false"

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import auth
import main
import uvicorn
from lan_sync import check_idempotency, save_idempotency


class OfflineLanAcceptanceTests(unittest.TestCase):
    def setUp(self):
        auth.init_db()

    def _new_client(self):
        jar = http.cookiejar.CookieJar()
        return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))

    def _start_server(self):
        sock = socket.socket()
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
        sock.close()
        cfg = uvicorn.Config(main.app, host="127.0.0.1", port=port, log_level="error")
        srv = uvicorn.Server(cfg)
        th = threading.Thread(target=srv.run, daemon=True)
        th.start()
        base = f"http://127.0.0.1:{port}"
        for _ in range(40):
            try:
                urllib.request.urlopen(f"{base}/api/health", timeout=0.5).read()
                break
            except Exception:
                time.sleep(0.1)
        return srv, th, base

    def test_idempotency_replay_helper(self):
        key = "idem-test-001"
        save_idempotency(key, "POST", "/api/files/upload", "u1", 200, {"ok": True, "file_id": "abc"})
        hit = check_idempotency(key, "POST", "/api/files/upload", "u1")
        self.assertIsNotNone(hit)
        self.assertEqual(hit[0], 200)
        self.assertEqual(hit[1]["file_id"], "abc")

    def test_offline_auth_lockout_rbac_files_backup_and_static_serving(self):
        srv, th, base = self._start_server()
        admin_opener = self._new_client()
        emp_opener = self._new_client()

        try:
            # 1. Verify /api/health reports offline mode without internet
            health = json.loads(urllib.request.urlopen(f"{base}/api/health").read().decode())
            self.assertTrue(health["ok"])
            self.assertTrue(health["offline_mode"])
            self.assertTrue(health["database_connected"])

            # 2. Initial Super Admin setup or login via username + password
            auth_status = json.loads(urllib.request.urlopen(f"{base}/api/auth/status").read().decode())
            if auth_status["setup_required"]:
                setup_req = urllib.request.Request(
                    f"{base}/api/auth/setup",
                    data=json.dumps({
                        "setup_key": "setup-key-offline-test",
                        "username": "officeadmin",
                        "email": "officeadmin@office.local",
                        "full_name": "Office Admin",
                        "password": "StrongAdminPassword!123",
                    }).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                setup_res = json.loads(admin_opener.open(setup_req).read().decode())
                admin_csrf = setup_res["csrf_token"]
                self.assertEqual(setup_res["user"]["username"], "officeadmin")
            else:
                with auth.db() as c:
                    if not c.execute("SELECT 1 FROM users WHERE username = 'officeadmin'").fetchone():
                        c.execute(
                            "INSERT INTO users(id, username, email, full_name, password_hash, role, status, must_change_password, created_at) VALUES(?, ?, ?, ?, ?, 'super_admin', 'active', 0, ?)",
                            ("office-admin-test", "officeadmin", "officeadmin@office.local", "Office Admin", auth.hashpw("StrongAdminPassword!123"), auth.now()),
                        )
                login_req = urllib.request.Request(
                    f"{base}/api/auth/login",
                    data=json.dumps({"username": "officeadmin", "password": "StrongAdminPassword!123"}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                setup_res = json.loads(admin_opener.open(login_req).read().decode())
                admin_csrf = setup_res["csrf_token"]

            # Verify Argon2id hash was stored (not plaintext)
            with auth.db() as c:
                row = c.execute("SELECT password_hash FROM users WHERE username = 'officeadmin'").fetchone()
                self.assertTrue(row["password_hash"].startswith("$argon2"))

            # 3. Admin creates an Employee local account
            create_emp_req = urllib.request.Request(
                f"{base}/api/auth/admin/users",
                data=json.dumps({
                    "username": "staff1",
                    "email": "staff1@office.local",
                    "full_name": "Staff Employee",
                    "role": "employee",
                    "password": "EmployeePass!123",
                }).encode(),
                headers={"Content-Type": "application/json", "X-CSRF-Token": admin_csrf},
                method="POST",
            )
            emp_created = json.loads(admin_opener.open(create_emp_req).read().decode())
            self.assertEqual(emp_created["role"], "employee")

            # 4. Trigger repeated bad logins to test Account Lockout -> HTTP 423 -> Admin Unlock
            for attempt in range(auth.MAX_FAILED_ATTEMPTS):
                bad_req = urllib.request.Request(
                    f"{base}/api/auth/login",
                    data=json.dumps({"username": "staff1", "password": "WrongPassword"}).encode(),
                    headers={"Content-Type": "application/json"},
                    method="POST",
                )
                with self.assertRaises(urllib.error.HTTPError) as exc_ctx:
                    emp_opener.open(bad_req)
                expected_code = 423 if attempt + 1 >= auth.MAX_FAILED_ATTEMPTS else 401
                self.assertEqual(exc_ctx.exception.code, expected_code)
                exc_ctx.exception.close()

            # Unlock via Admin
            unlock_req = urllib.request.Request(
                f"{base}/api/auth/admin/users/{emp_created['user_id']}/unlock",
                data=b"{}",
                headers={"Content-Type": "application/json", "X-CSRF-Token": admin_csrf},
                method="POST",
            )
            self.assertTrue(json.loads(admin_opener.open(unlock_req).read().decode())["ok"])

            # 5. Employee logs in after unlock & verifies RBAC blocks admin endpoints (403)
            emp_login_req = urllib.request.Request(
                f"{base}/api/auth/login",
                data=json.dumps({"username": "staff1", "password": "EmployeePass!123"}).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            emp_login_res = json.loads(emp_opener.open(emp_login_req).read().decode())
            self.assertEqual(emp_login_res["user"]["role"], "employee")

            with self.assertRaises(urllib.error.HTTPError) as rbac_ctx:
                emp_opener.open(f"{base}/api/auth/admin/overview")
            self.assertEqual(rbac_ctx.exception.code, 403)
            rbac_ctx.exception.close()

            # 6. Client 1 (Admin) uploads image into local Product_Images -> Client 2 (Employee) fetches exact bytes
            sample_bytes = b"\x89PNG\r\n\x1a\nLOCAL_OFFICE_TEST_PNG"
            boundary = "----LoveneetFileBoundary"
            mp_body = (
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="category"\r\n\r\nProduct_Images\r\n'
                f"--{boundary}\r\n"
                f'Content-Disposition: form-data; name="file"; filename="chair_sku101.png"\r\n'
                f"Content-Type: image/png\r\n\r\n"
            ).encode() + sample_bytes + f"\r\n--{boundary}--\r\n".encode()

            up_req = urllib.request.Request(
                f"{base}/api/files/upload",
                data=mp_body,
                headers={"Content-Type": f"multipart/form-data; boundary={boundary}", "X-CSRF-Token": admin_csrf},
                method="POST",
            )
            up_res = json.loads(admin_opener.open(up_req).read().decode())
            fid = up_res["file"]["id"]

            listed = json.loads(emp_opener.open(f"{base}/api/files?category=Product_Images").read().decode())
            self.assertEqual(listed["total"], 1)
            dl_bytes = emp_opener.open(f"{base}/api/files/{fid}/download").read()
            self.assertEqual(dl_bytes, sample_bytes)

            # 7. Admin creates verified backup & restores
            bak_req = urllib.request.Request(
                f"{base}/api/admin/backups/run",
                data=b"{}",
                headers={"Content-Type": "application/json", "X-CSRF-Token": admin_csrf},
                method="POST",
            )
            bak_res = json.loads(admin_opener.open(bak_req).read().decode())
            self.assertEqual(bak_res["backup"]["verified"], 1)

            rest_req = urllib.request.Request(
                f"{base}/api/admin/backups/restore",
                data=json.dumps({"backup_id": bak_res["backup"]["id"]}).encode(),
                headers={"Content-Type": "application/json", "X-CSRF-Token": admin_csrf},
                method="POST",
            )
            rest_res = json.loads(admin_opener.open(rest_req).read().decode())
            self.assertTrue(rest_res["ok"])

            # 8. Login history recorded attempts
            lh_data = json.loads(admin_opener.open(f"{base}/api/auth/admin/login-history").read().decode())
            self.assertGreaterEqual(len(lh_data["login_history"]), 2)

            # 9. Logout revokes session server-side
            out_req = urllib.request.Request(
                f"{base}/api/auth/logout",
                data=b"{}",
                headers={"Content-Type": "application/json", "X-CSRF-Token": admin_csrf},
                method="POST",
            )
            admin_opener.open(out_req).read()
            with self.assertRaises(urllib.error.HTTPError) as out_ctx:
                admin_opener.open(f"{base}/api/auth/me")
            self.assertEqual(out_ctx.exception.code, 401)
            out_ctx.exception.close()

            # 10. Built static frontend & local Tesseract asset verification
            html = urllib.request.urlopen(f"{base}/").read().decode("utf-8", errors="ignore")
            self.assertIn("Loveneet Suite", html)
            self.assertNotIn("fonts.googleapis.com", html)
            sw_js = urllib.request.urlopen(f"{base}/sw.js").read().decode("utf-8", errors="ignore")
            self.assertIn("loveneetsuite-static-v1", sw_js)
        finally:
            srv.should_exit = True
            th.join(timeout=3)


if __name__ == "__main__":
    unittest.main()
