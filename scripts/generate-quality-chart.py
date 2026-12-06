import json
import os
from pathlib import Path

for env_key in ("TEMP", "TMP", "MPLCONFIGDIR"):
    val = os.environ.get(env_key)
    if val:
        Path(val).mkdir(parents=True, exist_ok=True)

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.colors import ListedColormap
from matplotlib.patches import Patch

import editorial_style as es

ROOT = Path(__file__).resolve().parent.parent
RESULTS_PATH = ROOT / "benchmark" / "results.json"
OUT_DIR = ROOT / "docs" / "assets"

with open(RESULTS_PATH, "r", encoding="utf-8") as f:
    res = json.load(f)

t1 = res["track1_bug_hunt"]
t2 = res["track2_ministore"]
catches = res["real_world_cross_review_catches"]

es.apply_editorial_rc()

# Double-column print-native canvas: 194.0 x 148.0 mm
fig = plt.figure(figsize=(194.0 * es.MM, 148.0 * es.MM))

# Explicit calibrated axes coordinates (top reserved for shared frameless legend;
# generous middle gutter for Panel (b) & (d) y-tick labels)
ax_a = fig.add_axes([0.082, 0.560, 0.375, 0.310])
ax_b = fig.add_axes([0.625, 0.545, 0.345, 0.325])
ax_c = fig.add_axes([0.082, 0.100, 0.375, 0.310])
ax_d = fig.add_axes([0.625, 0.100, 0.345, 0.310])

# Shared top frameless legend (strict 1-to-1 binding for comparison methods)
legend_handles = [
    Patch(facecolor=es.C_SLATE, edgecolor="none", label="Antigravity Solo"),
    Patch(facecolor=es.C_TEAL, edgecolor="none", label="Codex Solo"),
    Patch(facecolor=es.C_BURGUNDY, edgecolor="none", label="Gemini + Codex"),
]
fig.legend(
    handles=legend_handles,
    loc="upper center",
    bbox_to_anchor=(0.51, 0.992),
    ncol=3,
    frameon=False,
    fontsize=9.2,
    columnspacing=1.8,
    handlelength=1.4,
)

# ------------------------------------------------------------------------------
# (a) Track 1: Defect Recall & Runtime Verification (%)
# ------------------------------------------------------------------------------
es.style_panel_tinted(ax_a, grid_axis="y")
es.add_panel_header(ax_a, "a", "Track 1 defect recall", x_title=0.105, y=1.04)

cond_keys = ["antigravity_solo", "codex_solo", "gemini_codex_orchestrated"]
cond_colors = [es.C_SLATE, es.C_TEAL, es.C_BURGUNDY]

strict_rec = [t1["conditions"][k]["strict_recall_pct"] for k in cond_keys]
partial_rec = [t1["conditions"][k]["partial_recall_pct"] for k in cond_keys]
runtime_pct = [
    t1["conditions"][k]["runtime_reproduced_bugs"] / t1["total_bugs"] * 100.0
    for k in cond_keys
]

x_a = np.arange(3)
w_a = 0.24
series_a = [
    [strict_rec[0], partial_rec[0], runtime_pct[0]],
    [strict_rec[1], partial_rec[1], runtime_pct[1]],
    [strict_rec[2], partial_rec[2], runtime_pct[2]],
]

for idx, (vals, col) in enumerate(zip(series_a, cond_colors)):
    offset = (idx - 1) * w_a
    ax_a.bar(x_a + offset, vals, width=w_a, color=col, edgecolor="white", linewidth=0.5, zorder=3)
    for gx, v in zip(x_a, vals):
        ax_a.text(
            gx + offset,
            v + 2.5,
            f"{v:.0f}",
            ha="center",
            va="bottom",
            fontsize=9.0,
            color=col,
        )

ax_a.text(
    0.98,
    0.96,
    "Precision = 100% (0 FP)",
    transform=ax_a.transAxes,
    ha="right",
    va="top",
    fontsize=9.0,
    color=es.REF_LINE,
)

ax_a.set_xticks(x_a)
ax_a.set_xticklabels(["Strict", "Incl. part.", "Runtime"], fontsize=9.2)
ax_a.set_ylim(0, 134)
ax_a.set_yticks([0, 25, 50, 75, 100])
ax_a.set_ylabel("Rate (%)", fontsize=10.0)

# ------------------------------------------------------------------------------
# (b) Per-Defect Hit Matrix (B1-B10) — Wine-Blush Sequential Heatmap
# ------------------------------------------------------------------------------
es.style_panel_clean_heatmap(ax_b)
es.add_panel_header(ax_b, "b", "Per-bug verification depth", x_title=0.115, y=1.04)

status_map = {"miss": 0, "partial": 1, "static": 2, "runtime": 3}
status_text = {0: "Miss", 1: "Part", 2: "Stat", 3: "Run"}
wine_discrete = ListedColormap(["#FBF9FA", "#F2E4E9", "#C18599", "#69253F"])

bug_short_labels = [
    "B1 Burst",
    "B2 Leak",
    "B3 Proto",
    "B4 LRU/TTL",
    "B5 Flight",
    "B6 Timing",
    "B7 Replay",
    "B8 Race",
    "B9 Path",
    "B10 Backoff",
]
bug_ids = [b["id"] for b in t1["bugs"]]
matrix = np.zeros((len(bug_ids), len(cond_keys)), dtype=int)
for r_idx, b_id in enumerate(bug_ids):
    for c_idx, ck in enumerate(cond_keys):
        matrix[r_idx, c_idx] = status_map[t1["conditions"][ck]["scores"][b_id]]

ax_b.imshow(matrix, cmap=wine_discrete, aspect="auto", vmin=0, vmax=3)
for r_idx in range(len(bug_ids)):
    for c_idx in range(len(cond_keys)):
        val = matrix[r_idx, c_idx]
        txt_col = "white" if val >= 2 else es.INK
        ax_b.text(
            c_idx,
            r_idx,
            status_text[val],
            ha="center",
            va="center",
            fontsize=9.0,
            color=txt_col,
        )

ax_b.set_xticks(range(3))
ax_b.set_xticklabels(["AG", "Codex", "G+C"], fontsize=9.2)
ax_b.set_yticks(range(len(bug_short_labels)))
ax_b.set_yticklabels(bug_short_labels, fontsize=9.0)
ax_b.set_xticks(np.arange(-0.5, 3, 1), minor=True)
ax_b.set_yticks(np.arange(-0.5, len(bug_ids), 1), minor=True)
ax_b.grid(which="minor", color="white", linestyle="-", linewidth=1.4)
ax_b.tick_params(which="minor", bottom=False, left=False)

# ------------------------------------------------------------------------------
# (c) Track 2: MiniStore Blind Test Pass Rate (%)
# ------------------------------------------------------------------------------
es.style_panel_tinted(ax_c, grid_axis="y")
es.add_panel_header(ax_c, "c", "Track 2 MiniStore pass rate", x_title=0.105, y=1.04)

t2_cats = ["Core (18)", "Adv. (4)", "All (22)"]
base_pcts = [
    t2["antigravity_solo"]["core_passed"] / t2["core_spec_total"] * 100.0,
    t2["antigravity_solo"]["adversarial_passed"] / t2["adversarial_total"] * 100.0,
    t2["antigravity_solo"]["total_passed"] / (t2["core_spec_total"] + t2["adversarial_total"]) * 100.0,
]
orch_pcts = [
    t2["gemini_codex_orchestrated"]["core_passed"] / t2["core_spec_total"] * 100.0,
    t2["gemini_codex_orchestrated"]["adversarial_passed"] / t2["adversarial_total"] * 100.0,
    t2["gemini_codex_orchestrated"]["total_passed"] / (t2["core_spec_total"] + t2["adversarial_total"]) * 100.0,
]
base_fracs = ["18/18", "0/4", "18/22"]
orch_fracs = ["18/18", "4/4", "22/22"]

x_c = np.arange(3)
w_c = 0.30
ax_c.bar(x_c - w_c / 2, base_pcts, width=w_c, color=es.C_SLATE, edgecolor="white", linewidth=0.5, zorder=3)
ax_c.bar(x_c + w_c / 2, orch_pcts, width=w_c, color=es.C_BURGUNDY, edgecolor="white", linewidth=0.5, zorder=3)

for i in range(3):
    ax_c.text(
        x_c[i] - w_c / 2,
        base_pcts[i] + 2.8,
        base_fracs[i],
        ha="center",
        va="bottom",
        fontsize=9.0,
        color=es.C_SLATE if base_pcts[i] > 0 else es.INK,
    )
    ax_c.text(
        x_c[i] + w_c / 2,
        orch_pcts[i] + 2.8,
        orch_fracs[i],
        ha="center",
        va="bottom",
        fontsize=9.0,
        color=es.C_BURGUNDY,
    )

ax_c.annotate(
    "ABA +\nRO-WAL",
    xy=(1.0, 62),
    xytext=(0.93, 56),
    ha="right",
    va="center",
    fontsize=9.0,
    color=es.C_BURGUNDY,
    arrowprops={"arrowstyle": "-", "color": es.C_BURGUNDY, "lw": 0.9, "alpha": 0.75},
)

ax_c.set_xticks(x_c)
ax_c.set_xticklabels(t2_cats, fontsize=9.2)
ax_c.set_ylim(0, 122)
ax_c.set_yticks([0, 25, 50, 75, 100])
ax_c.set_ylabel("Pass rate (%)", fontsize=10.0)

# ------------------------------------------------------------------------------
# (d) Cross-Model Defect Closure Across Real Projects (Monochrome GROUP_4STEP)
# ------------------------------------------------------------------------------
es.style_panel_horizontal(ax_d)
es.add_panel_header(ax_d, "d", "Cross-model defect closure", x_title=0.115, y=1.04)

proj_labels = ["TaskQueue", "MCP Server", "MiniStore"]
caught_vals = [c["real_defects_caught"] for c in catches]
fixed_vals = [c.get("fixed_in_sprint", 0) for c in catches]

y_d = np.arange(len(proj_labels))
# Alternating borderless row washes + focal highlight on MiniStore (index 2)
ax_d.axhspan(0 - 0.42, 0 + 0.42, color=es.ROW_STRIPE, lw=0, zorder=0)
ax_d.axhspan(2 - 0.42, 2 + 0.42, color=es.HERO_WASH, lw=0, zorder=0)

h_d = 0.28
c_caught = es.GROUP_4STEP[2]  # #7C99AE muted slate-blue
c_closed = es.GROUP_4STEP[0]  # #28323C deep charcoal ink

ax_d.barh(y_d + h_d / 2, caught_vals, height=h_d, color=c_caught, edgecolor="none", label="Caught", zorder=3)
ax_d.barh(y_d - h_d / 2, fixed_vals, height=h_d, color=c_closed, edgecolor="none", label="Closed", zorder=3)

for i in range(len(proj_labels)):
    ax_d.text(
        caught_vals[i] + 0.35,
        y_d[i] + h_d / 2,
        f"{caught_vals[i]}",
        va="center",
        ha="left",
        fontsize=9.0,
        color=c_caught,
    )
    if fixed_vals[i] > 0:
        ax_d.text(
            fixed_vals[i] + 0.35,
            y_d[i] - h_d / 2,
            f"{fixed_vals[i]}",
            va="center",
            ha="left",
            fontsize=9.0,
            color=c_closed,
        )
    else:
        ax_d.text(
            0.35,
            y_d[i] - h_d / 2,
            "audit-only",
            va="center",
            ha="left",
            fontsize=9.0,
            color=es.REF_LINE,
        )

ax_d.set_yticks(y_d)
ax_d.set_yticklabels(proj_labels, fontsize=9.2)
ax_d.set_ylim(-0.55, 2.55)
ax_d.set_xlim(0, 15.2)
ax_d.set_xticks([0, 4, 8, 12])
ax_d.set_xlabel("Defects (count)", fontsize=10.0)
ax_d.legend(loc="lower right", frameon=False, fontsize=9.0, handlelength=1.2)

es.save_editorial_figure(
    fig,
    OUT_DIR / "quality_benchmark.png",
    formats=("png", "pdf", "svg"),
    min_pt=9.0,
    dpi=600,
    width_range_mm=(180.0, 200.5),
)
