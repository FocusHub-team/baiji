import sys
import json
from rapidocr_onnxruntime import RapidOCR

sys.stdout.reconfigure(encoding="utf-8")

def main():
    if len(sys.argv) < 2:
        print(json.dumps({"ok": False, "error": "missing image path"}, ensure_ascii=False))
        sys.exit(1)

    img_path = sys.argv[1]
    engine = RapidOCR()
    result, _ = engine(img_path)

    if not result:
        print(json.dumps({"ok": True, "text": "", "lines": [], "blocks": []}, ensure_ascii=False))
        return

    blocks = []
    for item in result:
        box, txt, score = item[0], item[1], float(item[2])
        xs = [p[0] for p in box]
        ys = [p[1] for p in box]
        x_min, x_max = min(xs), max(xs)
        y_min, y_max = min(ys), max(ys)
        y_center = (y_min + y_max) / 2.0
        height = max(1.0, y_max - y_min)
        blocks.append({
            "text": str(txt).strip(),
            "score": round(score, 4),
            "x": round(x_min, 1),
            "y": round(y_center, 1),
            "h": round(height, 1),
        })

    # 按 y 坐标聚类成行，同行内按 x 坐标从左到右排序
    blocks.sort(key=lambda b: (b["y"], b["x"]))
    grouped = []
    for b in blocks:
        if not grouped:
            grouped.append([b])
            continue
        last_line = grouped[-1]
        avg_y = sum(x["y"] for x in last_line) / len(last_line)
        avg_h = sum(x["h"] for x in last_line) / len(last_line)
        if abs(b["y"] - avg_y) <= max(10.0, avg_h * 0.65):
            last_line.append(b)
        else:
            grouped.append([b])

    lines = []
    for line in grouped:
        line.sort(key=lambda b: b["x"])
        lines.append("  ".join(b["text"] for b in line if b["text"]))

    print(json.dumps({
        "ok": True,
        "text": "\n".join(lines),
        "lines": lines,
        "blocks": blocks,
    }, ensure_ascii=False))

if __name__ == "__main__":
    main()
