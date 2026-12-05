const dateLabels = {
  report_date: "研报日期",
  broker_disclosure_date: "机构披露",
  public_coverage_date: "公开报道",
};
const sourceLabels = {
  official_research_page: "机构研究",
  official_report_pdf: "研报原文",
  public_report_abstract: "研报摘要",
  broker_rating_disclosure: "机构披露",
  media_coverage: "媒体报道",
  rating_aggregator: "评级汇总",
};
const priceFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 });
const status = document.getElementById("research-status");

async function initialize() {
  const response = await fetch("/data/hk-equity-research.json");
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const { coverage, reports } = await response.json();

  const tabs = Array.from(document.querySelectorAll(".research-tabs [role=tab]"));
  const panel = document.getElementById("research-panel");
  const rows = document.getElementById("research-rows");
  const empty = document.getElementById("research-empty");
  const template = document.getElementById("research-row");
  document.getElementById("research-coverage").textContent = `港股机构研报 · ${coverage.from} 至 ${coverage.to}`;

  function selectCompany(selectedTab) {
    for (const tab of tabs) {
      const selected = tab === selectedTab;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    panel.setAttribute("aria-labelledby", selectedTab.id);

    const companyReports = reports.filter((report) => report.stock_code === selectedTab.dataset.code)
      .sort((a, b) => b.research_date.localeCompare(a.research_date));
    rows.replaceChildren(...companyReports.map((report) => {
      const row = template.content.cloneNode(true);
      const date = row.querySelector("time");
      date.dateTime = report.research_date;
      date.textContent = report.research_date;
      row.querySelector(".research-date-basis").textContent = dateLabels[report.date_basis];
      row.querySelector(".research-institution").textContent = report.institution_name;
      row.querySelector(".research-rating").textContent = report.rating_label;
      row.querySelector(".research-target").textContent = priceFormat.format(report.target_price);
      row.querySelector(".research-topic").textContent = report.report_topic;
      row.querySelector(".research-summary").textContent = report.summary;
      if (report.report_title) {
        const title = row.querySelector(".research-title");
        title.textContent = report.report_title;
        title.hidden = false;
      }
      const sources = row.querySelector(".research-sources");
      for (const source of report.sources) {
        const url = new URL(source.url);
        if (url.protocol !== "https:") continue;
        const link = document.createElement("a");
        link.href = url.href;
        link.textContent = sourceLabels[source.type];
        link.title = url.hostname;
        link.target = "_blank";
        link.rel = "noopener";
        sources.append(link);
      }
      return row;
    }));
    empty.hidden = companyReports.length > 0;
  }

  tabs.forEach((tab, index) => {
    tab.addEventListener("click", () => selectCompany(tab));
    tab.addEventListener("keydown", (event) => {
      const destinations = {
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        ArrowRight: (index + 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      if (!Object.hasOwn(destinations, event.key)) return;
      event.preventDefault();
      const nextTab = tabs[destinations[event.key]];
      selectCompany(nextTab);
      nextTab.focus();
    });
  });

  selectCompany(tabs[0]);
  document.getElementById("research-results").hidden = false;
  status.hidden = true;
}

initialize().catch(() => {
  status.textContent = "研报加载失败，请刷新页面重试。";
});
