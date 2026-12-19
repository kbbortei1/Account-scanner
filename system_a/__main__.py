"""Start System A:  python -m system_a"""
import webbrowser

import uvicorn

from .server import PORT, app, phone_url


def main() -> None:
    url = phone_url()
    print("\n  System A is running.")
    print(f"  On the phone (same Wi-Fi), scan the QR code at http://localhost:{PORT}/connect")
    print(f"  or open: {url}\n")
    try:
        import qrcode
        q = qrcode.QRCode(border=1)
        q.add_data(url)
        q.print_ascii(invert=True)
    except Exception:
        pass
    webbrowser.open(f"http://localhost:{PORT}/connect")
    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="warning")


if __name__ == "__main__":
    main()
