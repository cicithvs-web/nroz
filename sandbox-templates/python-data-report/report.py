"""Template Analisis Data & Laporan PDF/Grafik Otomatis (semua library sudah pre-installed di sandbox)."""
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import pandas as pd
import seaborn as sns

sns.set_theme(style="whitegrid", palette="deep")


def save_summary_chart(df: pd.DataFrame, x_col: str, y_col: str, title: str, out_path: str = "/workspace/artifacts/chart.png"):
    fig, ax = plt.subplots(figsize=(10, 5.5), dpi=160)
    sns.barplot(data=df, x=x_col, y=y_col, ax=ax)
    ax.set_title(title, fontsize=14, fontweight="bold", pad=12)
    plt.xticks(rotation=20, ha="right")
    plt.tight_layout()
    fig.savefig(out_path, dpi=160)
    plt.close(fig)
    return out_path


if __name__ == "__main__":
    sample = pd.DataFrame({"Bulan": ["Jan", "Feb", "Mar", "Apr"], "Pendapatan": [120, 165, 190, 240]})
    print("Chart disimpan ke:", save_summary_chart(sample, "Bulan", "Pendapatan", "Pertumbuhan Pendapatan"))
