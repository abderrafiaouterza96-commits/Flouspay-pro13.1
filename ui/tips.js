// FlousPay v13.0 — ui/tips.js
// Scientific Rule-Based Financial Advisor & Scenario Engine (Chapters 7, 8, 9 & Audit B1–B7):
// * Strict max 3 advisor messages at any time, prioritized by financial risk & dismissal memory
// * Early-cycle awareness (first 7 days -> 'تقدير أولي' badge & suppresses judgmental ratio alarms)
// * Unified HEALTH_LIMITS (50/30/20 + 65% commit limit + 3-6 month CV emergency fund)
// * Dynamic category grouping via groupOfCat (works for custom categories)
// * Celebrations, Ch. 9 Crisis/Raise/Extraordinary/Emergency-Rebuild guidance, & Explainable Purchase Simulator
import {
  overview, categoryCapsStatus, envelopeState, weekdaySpendingSeries, goalProgress,
  getDebtFreeDate, accountsView, monthIncome, toMain, addMonths, addDays, todayStr, r2,
  updateSettings, saveRecurring, groupOfCat, getHealthLimits, analyzeGoalsPlan,
  getCycleSurplusCandidate, dueAlerts, estimateMonthlyInterest, occurrences, spendFromGoal, newOpId,
} from "../finance.js";
import { ACCOUNT_TYPES, BUDGET_MODES, ADVISOR_CONSTANTS, ADEQUACY_BANDS } from "../constants.js";
import { kvGet, kvSet } from "../store.js";
import { t, catName, esc, fmt, weekdayName, dayTxt, accName } from "./i18n.js";
import { computeScientificAdvisory, evaluatePurchaseDecision } from "./advisorEngine.js";

const isLiabilityAccount = (type) => Boolean(ACCOUNT_TYPES.find((a) => a.id === type)?.liability);
const DISMISS_WINDOW_MS = 14 * 864e5;
let sessionDismissedTips = {};
let persistedDismissLoaded = false;

function billMonthlyMain(L, r) {
  const cur = (L.accById?.get(r.account) || {}).currency || L.main;
  const v = toMain(L, +r.amount || 0, cur);
  if (r.freq === "weekly") return r2(v * (52 / 12));
  if (r.freq === "quarterly") return r2(v / 3);
  if (r.freq === "yearly") return r2(v / 12);
  return r2(v);
}

function isTipDismissed(tipId, level, dismissedMap = sessionDismissedTips) {
  const rec = dismissedMap && dismissedMap[tipId];
  if (!rec) return false;
  if (Date.now() - (+rec.at || 0) > DISMISS_WINDOW_MS) return false;
  // Re-surface only if severity escalated to error/danger ("er")
  if (level === "er" && rec.level !== "er") return false;
  return true;
}

export function analyzeFinancialTips(L, month, now = todayStr(), { dismissedTips = sessionDismissedTips } = {}) {
  if (!L) {
    return {
      score: null, status: "none", tips: [], urgentTips: [], growthTips: [],
      celebrations: [], scenarios: [],
      crisisActive: false, crisisSuggested: false, alertSeverity: null,
      liquidAssets: 0, runwayDays: null, runwayMonths: null, survivalDaily: 0,
      recoverableTotal: 0, lentItems: [], billsAudit: { items: [], pauseableMonthly: 0, extraRunwayDays: 0 },
      debtRescue: null, roadmap: { step1Done: false, step2Done: false, step3Done: false, currentStep: 1 },
      income: 0, spent: 0, topFlexCat: null, bestLiquidAcc: null, sci: null, daily: null,
      isEarlyCycle: false, basis: "actual",
    };
  }

  const limits = getHealthLimits(L);
  const ov = overview(L, month, now);
  const sci = computeScientificAdvisory(L, month, now);
  const hl = sci.hl;
  const inc = ov.income;
  const spent = ov.totals.expense;
  const isEarlyCycle = !!hl.isEarlyCycle;
  const isStructuralDef = !!ov.daily?.isStructuralDeficit;
  const candidates = []; // strict 8-level hierarchy (most critical first)
  const celebrations = [];
  const scenarios = [];

  // Accounts & liquidity (B5: unified liability check via ACCOUNT_TYPES)
  const accs = accountsView(L, { asOf: now });
  const bestLiquidAcc = accs
    .filter((a) => !a.archived && !isLiabilityAccount(a.type) && a.balanceMain > 0 && a.savingsKind !== "goal" && a.savingsKind !== "seasonal")
    .sort((a, b) => b.balanceMain - a.balanceMain)[0] || null;
  const hasNegativeCash = accs.some((a) => !a.archived && !isLiabilityAccount(a.type) && a.balanceMain < -0.01);
  const liquidAssets = hl.liquidAssets;

  // Dynamic recurring bills audit via groupOfCat (B1)
  const bills = (L.fixed || []).map((r) => {
    const monthly = billMonthlyMain(L, r);
    const isOptional = Boolean(r.optional || groupOfCat(L, r.cat) === "personal");
    return { ...r, monthly, isOptional };
  });
  const activeBills = bills.filter((b) => !b.paused);
  const pauseableBills = activeBills.filter((b) => b.isOptional);
  const essentialBillsMonthly = r2(activeBills.filter((b) => !b.isOptional).reduce((s, b) => s + b.monthly, 0));
  const pauseableMonthly = r2(pauseableBills.reduce((s, b) => s + b.monthly, 0));

  // B4: unified essential hl.burnBaseline denominator (already excludes wants)
  const essentialBaseline = hl.burnBaseline > 0
    ? hl.burnBaseline
    : r2(essentialBillsMonthly + hl.monthlyDebt);
  const runwayMonths = essentialBaseline > 0 && liquidAssets > 0 ? r2(liquidAssets / essentialBaseline) : null;
  const runwayDays = runwayMonths != null ? Math.max(0, Math.round(runwayMonths * 30)) : null;

  let extraRunwayDays = 0;
  if (pauseableMonthly > 0 && hl.burnBaseline > 0 && liquidAssets > 0) {
    const curDays = (liquidAssets / hl.burnBaseline) * 30;
    const reducedBurn = Math.max(hl.burnBaseline * 0.35, hl.burnBaseline - pauseableMonthly);
    const newDays = (liquidAssets / reducedBurn) * 30;
    extraRunwayDays = Math.max(1, Math.round(newDays - curDays));
  }

  // Income change detection (drop >= 30% vs trailing 2 months, or raise >= 15%)
  const prevIncs = [monthIncome(L, addMonths(month, -1)), monthIncome(L, addMonths(month, -2))].filter((v) => v > 0);
  const avgPrevInc = prevIncs.length ? prevIncs.reduce((a, b) => a + b, 0) / prevIncs.length : 0;
  const incomeDropPct = !isEarlyCycle && avgPrevInc > 0 && inc > 0 && inc < avgPrevInc * 0.7
    ? Math.round(((avgPrevInc - inc) / avgPrevInc) * 100)
    : 0;
  const incomeRaiseAmt = avgPrevInc > 0 && inc >= avgPrevInc * 1.15 ? r2(inc - avgPrevInc) : 0;

  // Top flexible / overall category via groupOfCat (B1)
  const byCatEntries = Object.entries(ov.totals.byCat || {}).filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]);
  const topCatTxt = byCatEntries[0] ? catName(byCatEntries[0][0]) : "—";
  const topFlexEntry = byCatEntries.find(([k]) => groupOfCat(L, k) === "personal") || byCatEntries[0] || null;
  const topFlexCat = topFlexEntry ? { key: topFlexEntry[0], name: catName(topFlexEntry[0]), spent: topFlexEntry[1] } : null;

  // Priority 1: Basic living floor NOT guaranteed (structural deficit)
  if (isStructuralDef) {
    const planInc = ov.daily?.income || hl.planningIncome || inc;
    const topFix = [...activeBills].sort((a, b) => b.monthly - a.monthly)[0];
    const topPct = planInc > 0 && topFix ? Math.round((topFix.monthly / planInc) * 100) : 0;
    const defBody = topFix && topPct >= 25
      ? t("tipLivingDefTopB").replace("#top", topFix.name).replace("#pct", `${topPct}%`).replace("#gap", fmt(ov.daily.shortfallMonthly))
      : t("tipLivingDefB").replace("#", fmt(ov.daily.shortfallMonthly));
    candidates.push({
      id: "living_deficit",
      priority: 1,
      level: "er",
      icon: "🛑",
      title: t("tipLivingDefT"),
      body: defBody,
      actionLabel: t("tipActFixed"),
      actionType: "tab:x",
    });
  }

  // Priority 2: Negative cash / 30d cash crunch (even during early cycle)
  if (hasNegativeCash || (sci.cashFlow.firstDeficitDate && (inc > 0 || spent > 0 || sci.cashFlow.upcomingBills30 > 0))) {
    const daysLeft = sci.cashFlow.daysUntilDeficit ?? 0;
    candidates.push({
      id: "cash_crunch_30d",
      priority: 2,
      level: hasNegativeCash || daysLeft <= 14 ? "er" : "wa",
      icon: "⏳",
      title: t("sciCash30T"),
      body: t("sciCashCrunch")
        .replace("#", sci.cashFlow.firstDeficitDate || now)
        .replace("$", fmt(Math.abs(sci.cashFlow.lowestBalance))),
    });
  }

  // Priority 2: Bills or debt installments due within 7 days exceeding operating cash
  const horizonEnd = addDays(now, ADVISOR_CONSTANTS.dueBillHorizonDays);
  const dueDebtsAll = dueAlerts(L, now, ADVISOR_CONSTANTS.dueBillHorizonDays);
  const overdueDebts = dueDebtsAll.filter((d) => d.daysDelta < 0);
  const upcomingDue7 = [];

  for (const d of dueDebtsAll) {
    if (d.daysDelta < 0 || d.daysDelta > ADVISOR_CONSTANTS.dueBillHorizonDays) continue;
    const rawDebt = (L.debts || []).find((x) => x.id === d.id);
    const dueAmt = rawDebt && (+rawDebt.minPay || 0) > 0
      ? r2(toMain(L, +rawDebt.minPay, rawDebt.currency))
      : r2(toMain(L, d.remaining, d.currency));
    if (dueAmt > 0) {
      upcomingDue7.push({
        kind: "debt",
        id: d.id,
        name: d.name,
        due: d.due,
        amt: dueAmt,
        daysDelta: d.daysDelta,
      });
    }
  }
  for (const r of L.fixed || []) {
    if (r.paused) continue;
    const acc = L.accById?.get(r.account);
    const amt = r2(toMain(L, +r.amount || 0, acc?.currency || L.main));
    if (!(amt > 0)) continue;
    const occ = occurrences(r, addDays(now, -1), horizonEnd, 10);
    for (const dt of occ) {
      if (dt < now || dt > horizonEnd) continue;
      const daysDelta = Math.max(0, Math.round((new Date(dt) - new Date(now)) / 864e5));
      upcomingDue7.push({
        kind: "bill",
        id: r.id,
        name: r.name,
        due: dt,
        amt,
        daysDelta,
      });
    }
  }
  upcomingDue7.sort((a, b) => a.daysDelta - b.daysDelta || b.amt - a.amt);
  const totalDue7 = r2(upcomingDue7.reduce((s, x) => s + x.amt, 0));

  if (upcomingDue7.length && sci.cashFlow.startCash < totalDue7) {
    const top7 = upcomingDue7[0];
    const gap = r2(Math.max(0, totalDue7 - sci.cashFlow.startCash));
    candidates.push({
      id: top7.kind === "debt" ? `debt_due_7d_${top7.id}` : "bills_due_7d",
      priority: 3,
      level: top7.daysDelta <= 2 ? "er" : "wa",
      icon: "⏰",
      title: top7.name,
      body: t("sciCashDueGap")
        .replace("#", fmt(top7.amt))
        .replace("$", String(top7.daysDelta))
        .replace("@", fmt(sci.cashFlow.startCash))
        .replace("¤", fmt(gap)),
      actionLabel: t(top7.kind === "debt" ? "tipActDebts" : "tipActFixed"),
      actionType: top7.kind === "debt" ? "tab:d" : "tab:x",
    });
  }

  // Priority 4: Overdue debts / high-APR debt / Debt Rescue math
  if (overdueDebts.length) {
    const topOver = overdueDebts[0];
    candidates.push({
      id: `debt_overdue_${topOver.id}`,
      priority: 4,
      level: "er",
      icon: "⏰",
      title: topOver.name,
      body: `${topOver.due} · ${fmt(topOver.remaining, topOver.currency)}`,
      actionLabel: t("tipActDebts"),
      actionType: "tab:d",
    });
  }
  const activeDebts = (L.debts || [])
    .map((d) => ({
      ...d,
      remMain: r2(toMain(L, Math.max(0, (+d.total || 0) - (+d.paid || 0)), d.currency)),
      monthlyInterest: estimateMonthlyInterest(d),
    }))
    .filter((d) => d.remMain > 0.01);
  let debtRescue = null;
  if (activeDebts.length) {
    const totalDebt = r2(activeDebts.reduce((s, d) => s + d.remMain, 0));
    const curPay = +L.settings?.pay || 0;
    const estPay = curPay > 0 ? curPay : Math.max(100, r2((inc > 0 ? inc * (ADVISOR_CONSTANTS.defaultPaySelfPct / 100) : totalDebt / 12)));
    const snowPlan = getDebtFreeDate(L, { monthlyPayment: estPay, strategy: "snowball", now });
    const avalPlan = getDebtFreeDate(L, { monthlyPayment: estPay, strategy: "avalanche", now });
    const boostAmt = Math.max(100, r2(pauseableMonthly > 0 ? pauseableMonthly : estPay * 0.2));
    const boostPlan = getDebtFreeDate(L, { monthlyPayment: estPay + boostAmt, strategy: "snowball", now });
    const snowFirst = [...activeDebts].sort((a, b) => a.remMain - b.remMain)[0];
    const avalFirst = [...activeDebts].sort((a, b) => (+b.apr || 0) - (+a.apr || 0) || a.remMain - b.remMain)[0];
    debtRescue = {
      count: activeDebts.length,
      totalDebt,
      curPay,
      snowEnabled: !!L.settings?.snow,
      snowFirst,
      avalFirst,
      hasAprDiff: activeDebts.some((d) => (+d.apr || 0) > 0),
      snowMonths: snowPlan.months,
      avalMonths: avalPlan.months,
      boostAmt,
      boostMonths: boostPlan.months,
      monthsSaved: snowPlan.months && boostPlan.months && snowPlan.months > boostPlan.months ? snowPlan.months - boostPlan.months : 0,
      math: sci.debtMath,
    };
    const highApr = activeDebts.find((d) => (+d.apr || 0) >= 12);
    if (highApr) {
      candidates.push({
        id: "high_apr_debt",
        priority: 4,
        level: (+highApr.apr || 0) >= 20 ? "er" : "wa",
        icon: "💳",
        title: highApr.name,
        body: `${t("dAprLbl")}: ${highApr.apr}% · ${fmt(highApr.monthlyInterest, highApr.currency)}/${t("month")}`,
        actionLabel: t("tipActDebts"),
        actionType: "tab:d",
      });
    } else if (!(curPay > 0)) {
      candidates.push({
        id: "debt_plan",
        priority: 7,
        level: "info",
        icon: "💳",
        title: t("tipDebtPlanT"),
        body: t("tipDebtPlanB").replace("#", fmt(totalDebt)),
        actionLabel: t("tipActDebts"),
        actionType: "tab:d",
      });
    }
  } else if ((L.debts || []).some((d) => (+d.paid || 0) > 0)) {
    celebrations.push({ id: "cel_debt_free", icon: "🏆", title: t("dfDone") });
  }

  // Priority 5: Critical Emergency Fund (< 1 month) — 1 month safety first when adequacy < 2.0
  const targetEmgMonths = sci.volatility.targetMonths || limits.emergencyOkMonths;
  const isTightAdequacy = hl.adequacyRatio != null && hl.adequacyRatio >= ADEQUACY_BANDS.tightMin && hl.adequacyRatio < ADEQUACY_BANDS.comfortableMin;
  if (hl.emergencyMonths != null && hl.burnBaseline > 0) {
    if (hl.emergencyMonths < limits.emergencyMinMonths) {
      const firstMonthAmt = fmt(r2(hl.burnBaseline));
      const fullTargetAmt = fmt(r2(hl.burnBaseline * targetEmgMonths));
      candidates.push({
        id: "emerg_critical",
        priority: 5,
        level: "er",
        icon: "🛡️",
        title: t("tipEmgLowT"),
        body: isTightAdequacy
          ? t("tipEmgTightB").replace("#", hl.emergencyMonths.toFixed(1)).replace("$", firstMonthAmt)
          : t("tipEmgLowB").replace("#", hl.emergencyMonths.toFixed(1)).replace("$", fullTargetAmt),
        actionLabel: t("tipActGoals"),
        actionType: "tab:g",
      });
    } else if (hl.emergencyMonths < targetEmgMonths) {
      candidates.push({
        id: "emerg_low",
        priority: 7,
        level: "wa",
        icon: "🛡️",
        title: t("tipEmgLowT"),
        body: t("tipEmgLowB").replace("#", hl.emergencyMonths.toFixed(1)).replace("$", fmt(r2(hl.burnBaseline * targetEmgMonths))),
        actionLabel: t("tipActGoals"),
        actionType: "tab:g",
      });
    } else {
      celebrations.push({
        id: "cel_emerg_ok",
        icon: "🛡️",
        title: t("tipEmgOkT"),
        body: t("tipEmgOkB").replace("#", hl.emergencyMonths.toFixed(1)),
      });
    }
  }

  // Priority 2/6: No income or income drop (>= 30%)
  if (!(inc > 0) && !isEarlyCycle && !(hl.planningIncome > 0)) {
    candidates.push({
      id: "no_income",
      priority: 6,
      level: "wa",
      icon: "💵",
      title: t("tipNoIncT"),
      body: t("tipNoIncB"),
      actionLabel: t("tipNoIncAct"),
      actionType: "settings:detBud",
    });
  } else if (incomeDropPct >= 30) {
    candidates.push({
      id: "income_drop",
      priority: 2,
      level: "er",
      icon: "📉",
      title: t("advIncomeDropT"),
      body: t("advIncomeDropB").replace("#", String(incomeDropPct)),
    });
  }

  // Ch. 7 Early-cycle protection + structural deficit guard: never urge saving or pace austerity when living floor isn't covered
  if (inc > 0 && !isEarlyCycle && !isStructuralDef) {
    if (hl.savingsRate < 0) {
      candidates.push({
        id: "deficit",
        priority: 6,
        level: "er",
        icon: "🚨",
        title: t("tipDeficitT"),
        body: t("tipDeficitB").replace("#", fmt(spent - inc)).replace("$", topCatTxt),
        actionLabel: t("tipActBudget"),
        actionType: "modal:budget",
      });
    } else if (hl.savingsRate < limits.savingsWarn) {
      candidates.push({
        id: "low_savings",
        priority: 7,
        level: "wa",
        icon: "⚖️",
        title: t("tipLowSavT"),
        body: t("tipLowSavB").replace("#", hl.savingsRate.toFixed(0)).replace("$", topCatTxt),
      });
    } else if (hl.savingsRate >= limits.savingsGood) {
      celebrations.push({
        id: "cel_good_sav",
        icon: "🌟",
        title: t("tipGoodSavT"),
        body: t("tipGoodSavB").replace("#", hl.savingsRate.toFixed(0)).replace("$", fmt(inc - spent)),
      });
    }
  }

  if (!isEarlyCycle && !isStructuralDef && ov.forecast?.applicable && ov.forecast.income > 0 && ov.forecast.diff < -1) {
    const safeDay = ov.daily?.perDay != null ? fmt(ov.daily.perDay) : fmt(0);
    candidates.push({
      id: "pace_over",
      priority: 6,
      level: "er",
      icon: "⏱️",
      title: t("tipPaceOverT"),
      body: t("tipPaceOverB").replace("#", fmt(Math.abs(ov.forecast.diff))).replace("$", safeDay),
    });
  }

  const overHits = [];
  if (L.cfg?.mode === BUDGET_MODES.envelope) {
    const env = envelopeState(L, month);
    for (const r of env.rows || []) {
      const cap = r2(Math.max(0, r.rolloverIn) + r.assigned);
      if (cap > 0) {
        const pct = Math.round((r.spent / cap) * 100);
        if (pct >= 85) overHits.push({ cat: r.cat, pct });
      }
    }
    overHits.sort((a, b) => b.pct - a.pct);
  } else {
    for (const c of categoryCapsStatus(L, month)) {
      if (c.pct >= 85) overHits.push({ cat: c.cat, pct: Math.round(c.pct) });
    }
  }
  if (overHits.length) {
    const topHit = overHits[0];
    candidates.push({
      id: "cap_warn",
      priority: 6,
      level: topHit.pct > 100 ? "er" : "wa",
      icon: "🔔",
      title: t("tipCapWarnT"),
      body: t("tipCapWarnB").replace("#", catName(topHit.cat)).replace("$", String(topHit.pct)),
      actionLabel: t("tipActBudget"),
      actionType: L.cfg?.mode === BUDGET_MODES.envelope ? "settings:detBud" : "modal:budget",
    });
  }

  if (hl.commitmentRatio != null && hl.commitmentRatio > limits.commitGood && !isStructuralDef) {
    const isDanger = hl.commitmentRatio > limits.commitWarn;
    candidates.push({
      id: isDanger ? "debt_spiral" : "commit_high",
      priority: isDanger ? 4 : 6,
      level: isDanger ? "er" : "wa",
      icon: "📌",
      title: t(isDanger ? "advDebtSpiralT" : "tipCommitHighT"),
      body: t(isDanger ? "advDebtSpiralB" : "tipCommitHighB").replace("#", Math.round(hl.commitmentRatio).toString()),
      actionLabel: t("tipActFixed"),
      actionType: "tab:x",
    });
  }

  if (sci.anomalies.length) {
    const topAnom = sci.anomalies[0];
    const msgKey = topAnom.kind === "one_off" ? "sciAnomOneOff" : "sciAnomHabit";
    candidates.push({
      id: `anom_${topAnom.cat}`,
      priority: 6,
      level: topAnom.zScore >= 2.2 ? "er" : "wa",
      icon: "🔬",
      title: t("sciAnomT").replace("#", catName(topAnom.cat)),
      body: t(msgKey).replace("$", String(topAnom.pctAboveMean)).replace("@", topAnom.zScore.toFixed(1)),
    });
  }

  // Quick Cash Receivables ("Owed to me")
  const lentItems = (L.lent || [])
    .map((l) => ({
      ...l,
      remMain: r2(toMain(L, Math.max(0, (+l.total || 0) - (+l.paid || 0) - (+l.writtenOff || 0)), l.currency)),
    }))
    .filter((l) => l.remMain > 0.01)
    .sort((a, b) => (a.due || "9999").localeCompare(b.due || "9999") || b.remMain - a.remMain);
  const recoverableTotal = r2(lentItems.reduce((s, x) => s + x.remMain, 0));
  if (recoverableTotal > 0 && ((inc > 0 && spent > inc) || (runwayDays != null && runwayDays < 45))) {
    candidates.push({
      id: "lent_recover",
      priority: 6,
      level: "wa",
      icon: "🤝",
      title: t("advLentCardT"),
      body: t("advLentCardB").replace("#", fmt(recoverableTotal)).replace("#", String(lentItems.length)),
      actionLabel: t("advLentAct"),
      actionType: "tab:lent",
    });
  }

  // Priority 7: Goal delays / structural creeps
  const goalsPlan = analyzeGoalsPlan(L, now);
  const delayedGoal = goalsPlan.find((g) => g.status === "behind" && g.shortfall > 0);
  if (delayedGoal && !isStructuralDef) {
    candidates.push({
      id: `goal_delay_${delayedGoal.id}`,
      priority: 7,
      level: "info",
      icon: "🎯",
      title: delayedGoal.name,
      body: t("goalShortfallHint").replace("#", fmt(delayedGoal.shortfall)),
      actionLabel: t("tipActGoals"),
      actionType: "tab:g",
    });
  }

  // Priority 8: End-of-cycle unallocated surplus sweep opportunity (suppressed when structural deficit)
  const surplus = !isStructuralDef ? getCycleSurplusCandidate(L, month, now) : null;
  if (surplus) {
    candidates.push({
      id: "cycle_surplus",
      priority: 8,
      level: "info",
      icon: "✨",
      title: t("advSurplusT"),
      body: t("advSurplusB").replace("#", fmt(surplus.remaining)),
      actionLabel: t("advSurplusAct"),
      actionType: "sweep:surplus",
    });
  }

  // Ch. 9 Contextual Scenarios
  if (ov.totals.reserveSpend > 0) {
    const monthlyRebuild = r2(Math.max(100, ov.totals.reserveSpend / 5));
    scenarios.push({
      id: "scen_rebuild",
      icon: "🛡️",
      title: t("scenRebuildT"),
      body: t("scenRebuildB").replace("#", fmt(ov.totals.reserveSpend)).replace("$", fmt(monthlyRebuild)),
    });
  }
  if (incomeDropPct >= 30 || L.settings?.crisisMode) {
    const freezeRank = { low: 0, medium: 1, high: 2 };
    const freezeList = goalsPlan
      .filter((g) => !g.done)
      .sort((a, b) => (freezeRank[a.priority] ?? 1) - (freezeRank[b.priority] ?? 1));
    const freezeNames = freezeList.slice(0, 2).map((g) => g.name).join("، ");
    scenarios.push({
      id: "scen_drop",
      icon: "🚨",
      title: t("scenDropT"),
      body: t("scenDropB").replace("#", freezeNames || "—"),
    });
  }
  if (incomeRaiseAmt > 0) {
    const saveAdd = r2(incomeRaiseAmt * ADVISOR_CONSTANTS.raiseSaveShare);
    const funAdd = r2(incomeRaiseAmt * ADVISOR_CONSTANTS.raiseLifestyleShare);
    scenarios.push({
      id: "scen_raise",
      icon: "📈",
      title: t("scenRaiseT"),
      body: t("scenRaiseB").replace("#", fmt(incomeRaiseAmt)).replace("$", fmt(saveAdd)).replace("@", fmt(funAdd)),
    });
  }
  if (ov.totals.extraIncome > 0) {
    const saveShare = r2(ov.totals.extraIncome * ADVISOR_CONSTANTS.extraIncomeSaveShare);
    const funShare = r2(ov.totals.extraIncome * ADVISOR_CONSTANTS.extraIncomeFunShare);
    scenarios.push({
      id: "scen_extra",
      icon: "🎁",
      title: t("scenExtraT"),
      body: t("scenExtraB").replace("#", fmt(ov.totals.extraIncome)).replace("$", fmt(saveShare)).replace("@", fmt(funShare)),
    });
  }

  // Filter dismissed tips & enforce STRICT MAX 3 MESSAGES (Ch. 7 rule)
  const levelRank = { er: 0, wa: 1, info: 2, ok: 3 };
  const visible = candidates
    .filter((c) => !isTipDismissed(c.id, c.level, dismissedTips))
    .sort((a, b) => (a.priority - b.priority) || ((levelRank[a.level] ?? 9) - (levelRank[b.level] ?? 9)));

  const tips = visible.slice(0, ADVISOR_CONSTANTS.maxAdvisorMessages);
  const urgentTips = tips.filter((x) => x.level === "er" || x.level === "wa");
  const growthTips = [];

  for (const cr of sci.creeps) {
    growthTips.push({
      id: `creep_${cr.cat}`, level: "wa", icon: "🪜",
      title: t("sciCreepT").replace("#", catName(cr.cat)),
      body: t("sciCreepB").replace("$", String(cr.growthPct)).replace("¤", fmt(cr.deltaMonthly)),
    });
  }
  for (const lk of sci.leaks.slice(0, 2)) {
    const lbl = lk.isCategory ? catName(lk.cat) : lk.label;
    growthTips.push({
      id: `leak_${lk.label}`, level: "info", icon: "☕",
      title: t("sciLeakT").replace("#", lbl),
      body: t("sciLeakB").replace("$", String(lk.count30d)).replace("#", fmt(lk.monthlyCost)).replace("@", fmt(lk.annualCost)).replace("¤", fmt(lk.annualSaved30Pct)),
    });
  }
  const wk = weekdaySpendingSeries(L, month);
  if (wk.peak && wk.peak.pctOfTotal >= 28 && wk.total > 0) {
    growthTips.push({
      id: "peak_day", level: "info", icon: "📅",
      title: t("tipPeakDayT"),
      body: t("tipPeakDayB").replace("#", weekdayName(wk.peak.jsDay)).replace("$", Math.round(wk.peak.pctOfTotal).toString()),
    });
  }
  const activeGoals = (L.goals || []).map((g) => ({ ...g, ...goalProgress(g) })).filter((g) => !g.done);
  if (activeGoals.some((g) => g.pct >= 75 && g.remaining > 0)) {
    const nearGoal = activeGoals.find((g) => g.pct >= 75 && g.remaining > 0);
    celebrations.push({
      id: `cel_goal_${nearGoal.id}`,
      icon: "🎯",
      title: t("tipGoalNearT"),
      body: t("tipGoalNearB").replace("#", nearGoal.name).replace("$", Math.round(nearGoal.pct).toString()).replace("@", fmt(nearGoal.remaining)),
    });
  }

  // Crisis & Survival calculations (B2: commitWarn = 65%)
  const crisisActive = !!L.settings?.crisisMode;
  const crisisSuggested = (!isEarlyCycle && inc > 0 && spent > inc) || incomeDropPct >= 30
    || (hl.commitmentRatio != null && hl.commitmentRatio > limits.commitWarn)
    || (runwayDays != null && runwayDays < 30);

  const remDays = Math.max(1, ov.daily?.days || 30);
  const pendingEss = ov.forecast?.applicable ? Math.min(essentialBillsMonthly, ov.forecast.pendingBills || 0) : 0;
  const survivalPool = inc > 0
    ? Math.max(0, (inc - spent) - pendingEss)
    : Math.max(0, liquidAssets * (remDays / Math.max(30, runwayDays || 30)) - pendingEss);
  const survivalDaily = r2(survivalPool / remDays);

  const step1Done = (inc > 0 || spent > 0) && !(inc > 0 && spent > inc) && incomeDropPct < 30 && (runwayDays == null || runwayDays >= 14);
  const step2Done = step1Done && (hl.commitmentRatio == null || hl.commitmentRatio <= limits.commitGood) && (activeDebts.length === 0 || (+L.settings?.pay || 0) > 0);
  const step3Done = step2Done && (hl.emergencyMonths == null || hl.emergencyMonths >= targetEmgMonths) && (L.goals || []).length > 0;
  const currentStep = !step1Done ? 1 : !step2Done ? 2 : 3;

  let score = null;
  if (inc > 0 || spent > 0 || liquidAssets > 0) {
    let pts = 0;
    if (hl.savingsRate != null) pts += Math.max(0, Math.min(35, Math.round(((hl.savingsRate + 10) / 35) * 35)));
    else if (inc === 0 && spent === 0) pts += 15;
    if (hl.emergencyMonths != null) pts += Math.max(0, Math.min(30, Math.round((hl.emergencyMonths / targetEmgMonths) * 30)));
    else pts += 10;
    if (hl.commitmentRatio != null) pts += Math.max(0, Math.min(20, Math.round(((80 - hl.commitmentRatio) / 50) * 20)));
    else pts += 15;
    const hasOver = overHits.some((h) => h.pct > 100);
    const hasDeficit = inc > 0 && spent > inc;
    pts += hasDeficit ? 0 : hasOver ? 7 : 15;
    score = Math.max(0, Math.min(100, pts));
  }

  const status = score == null ? "none" : score >= 75 ? "ok" : score >= 45 ? "wa" : "er";
  const hasEr = tips.some((x) => x.level === "er");
  const hasWa = tips.some((x) => x.level === "wa");
  const alertSeverity = hasEr ? "er" : (hasWa || crisisActive || crisisSuggested) ? "wa" : null;

  return {
    score, status, tips, urgentTips: tips, growthTips: growthTips.slice(0, 3),
    celebrations, scenarios,
    crisisActive, crisisSuggested, alertSeverity,
    liquidAssets, runwayDays, runwayMonths, survivalDaily,
    recoverableTotal, lentItems,
    billsAudit: { items: bills, pauseableMonthly, extraRunwayDays },
    debtRescue,
    roadmap: { step1Done, step2Done, step3Done, currentStep },
    income: inc, spent, topFlexCat, bestLiquidAcc, sci, daily: ov.daily,
    isEarlyCycle, basis: hl.basis, surplus,
  };
}

export function getAdvisorAlertBadge(L, month, now = todayStr()) {
  const rep = analyzeFinancialTips(L, month, now);
  return {
    severity: rep.alertSeverity,
    crisisActive: rep.crisisActive,
    crisisSuggested: rep.crisisSuggested,
    survivalDaily: rep.survivalDaily,
    isEarlyCycle: rep.isEarlyCycle,
    topTip: rep.tips[0] || null,
  };
}

export function simulateShockPlan(arg1, arg2 = {}, arg3, arg4) {
  if (typeof arg2 === "string" && /^\d{4}-\d{2}$/.test(arg2)) {
    const L = arg1;
    const month = arg2;
    const mode = typeof arg3 === "string" ? arg3 : (arg3?.mode || "delay10");
    const now = typeof arg4 === "string" ? arg4 : todayStr();
    const rep = analyzeFinancialTips(L, month, now);
    if (mode === "delay10") {
      const avail = r2(Math.max(0, rep.sci?.cashFlow?.startCash ?? rep.liquidAssets ?? 0));
      const essMonthly = rep.sci?.hl?.burnBaseline || 0;
      const essDailyCap = essMonthly > 0 ? r2(essMonthly / 30) : r2(avail / 10);
      const safeDailyEssentials = r2(Math.max(0, Math.min(avail / 10, essDailyCap > 0 ? essDailyCap : avail / 10)));
      const need10 = r2(safeDailyEssentials * 10);
      const body = t("advShockDelayBody")
        .replace("#", fmt(safeDailyEssentials))
        .replace("$", fmt(avail));
      return { mode, avail, need10, safeDailyEssentials, essDailyCap, ok: avail >= need10, body };
    }
    const msg = simulateShockPlan(rep, typeof arg3 === "object" ? arg3 : { mode, value: mode === "income" ? 30 : 1000 });
    return { mode, body: msg };
  }

  const rep = arg1;
  const { mode = "expense", value = 0 } = arg2 || {};
  const val = Math.max(0, +value || 0);
  if (!(val > 0) && mode !== "delay10") return "";
  if (mode === "delay10") {
    const avail = r2(Math.max(0, rep.sci?.cashFlow?.startCash ?? rep.liquidAssets ?? 0));
    const essMonthly = rep.sci?.hl?.burnBaseline || 0;
    const essDailyCap = essMonthly > 0 ? r2(essMonthly / 30) : r2(avail / 10);
    const safeDailyEssentials = r2(Math.max(0, Math.min(avail / 10, essDailyCap > 0 ? essDailyCap : avail / 10)));
    return t("advShockDelayBody")
      .replace("#", fmt(safeDailyEssentials))
      .replace("$", fmt(avail));
  }
  if (mode === "income") {
    const pct = Math.min(95, Math.max(1, val));
    const inc = rep.income || 0;
    const dropAmt = r2((inc * pct) / 100);
    const newCeil = r2(Math.max(0, inc - dropAmt));
    return t("advShockIncRes")
      .replace("#", String(Math.round(pct)))
      .replace("$", fmt(dropAmt))
      .replace("@", fmt(newCeil));
  }
  const bestAccLabel = rep.bestLiquidAcc ? accName(rep.bestLiquidAcc) : t("tx");
  const catLbl = rep.topFlexCat ? rep.topFlexCat.name : t("pe");
  if (rep.liquidAssets >= val) {
    const dailyCut = r2(val / 30);
    return t("advShockSafe")
      .replace("#", bestAccLabel)
      .replace("$", catLbl)
      .replace("@", fmt(dailyCut));
  }
  const gap = r2(val - rep.liquidAssets);
  const monthlyCut = r2(gap / 2);
  return t("advShockGap")
    .replace("#", fmt(gap))
    .replace("$", fmt(monthlyCut));
}

function renderPurchaseDecisionHtml(rep, L, buyState) {
  const amt = +buyState.amount || 0;
  if (!(amt > 0) || !rep.sci) return "";
  const dec = evaluatePurchaseDecision({
    amount: amt,
    months: buyState.months,
    apr: buyState.apr || 0,
    goalId: buyState.goalId || null,
    rep,
    L,
    hl: rep.sci.hl,
    sci: rep.sci,
    daily: rep.daily,
  });
  if (!dec) return "";

  const verdictKey = dec.verdict === "safe" ? "sciBuySafe" : dec.verdict === "caution" ? "sciBuyCaution" : "sciBuyDefer";
  const verdictIcon = dec.verdict === "safe" ? "✅" : dec.verdict === "caution" ? "⚠️" : "🛑";
  const delayTxt = dec.goalDelayMonths != null ? String(dec.goalDelayMonths) : "—";
  const planHtml = dec.verdict !== "safe"
    ? (dec.waitPlan
      ? `<div class="sci-alt nm">💡 ${esc(t("sciBuyWaitPlan").replace("#", fmt(dec.waitPlan.monthlySave)).replace("$", String(dec.waitPlan.months)))}</div>`
      : `<div class="sci-alt nm">💡 ${esc(t("sciBuyPlan").replace("#", fmt(dec.safeWeeklySave)))}</div>`)
    : "";

  return `
    <div class="sci-verdict is-${esc(dec.verdict)}">
      <b>${verdictIcon} ${esc(t(verdictKey))}</b>
      ${dec.fundedFromGoal ? `
        <div class="nm" style="color:var(--ok);margin-top:4px">🎯 ${esc(t("sciBuyGoalOk").replace("#", dec.fundedFromGoal.name))}</div>
        <button type="button" class="btn" data-spend-from-goal="${esc(dec.fundedFromGoal.id)}" data-spend-amt="${dec.amount}" style="margin-top:6px">${esc(t("sciBuyGoalConfirm"))}</button>
      ` : `
        <div class="nm">${esc(
          t("sciBuyImpact")
            .replace("$", String(dec.runwayLostDays))
            .replace("#", fmt(dec.postLiquid))
            .replace("@", delayTxt)
        )}</div>
      `}
      ${dec.months > 1 ? `
        <div class="mu nm">${esc(t("sciBuyTotalInst").replace("#", fmt(dec.totalInstallmentCost)).replace("$", String(dec.months)).replace("@", fmt(dec.monthlyOutlay)))}</div>
        <div class="mu nm">${esc(t("sciBuyDtiNew").replace("#", String(dec.newCommitRatio ?? "—")))}${dec.interestCost > 0 ? ` · ${esc(t("sciBuyInterest").replace("#", fmt(dec.interestCost)))} (${dec.interestPct}%)` : ` · 0%`}</div>
      ` : ""}
      <ul class="sci-why-list">
        ${dec.reasons.map((r) => `<li>${esc(t("sciBuyWhy_" + r) !== "sciBuyWhy_" + r ? t("sciBuyWhy_" + r) : r)}</li>`).join("")}
      </ul>
      ${planHtml}
    </div>
  `;
}

function renderTipCardHtml(tip) {
  return `
    <div class="tip-card is-${esc(tip.level)}">
      <div class="tip-ic" aria-hidden="true">${tip.icon}</div>
      <div class="tip-body">
        <div class="row" style="border:0;padding:0;align-items:flex-start;gap:6px">
          <b>${esc(tip.title)}</b>
          <button type="button" class="ic" data-dismiss-tip="${esc(tip.id)}" data-dismiss-lvl="${esc(tip.level)}" title="${esc(t("closeB"))}" aria-label="${esc(t("closeB"))}" style="min-width:28px;min-height:28px;font-size:.82rem">✕</button>
        </div>
        <p class="mu">${esc(tip.body)}</p>
        ${tip.actionLabel ? `<button type="button" class="btn g tip-act" data-tipact="${esc(tip.actionType)}">${esc(tip.actionLabel)}</button>` : ""}
      </div>
    </div>
  `;
}

let shockState = { mode: "expense", value: "" };
let buyState = { amount: "", months: 1, apr: "", goalId: "" };

export function renderFinancialAdvisor(container, L, month, { onAction, onRefresh } = {}) {
  if (!container) return;
  if (!persistedDismissLoaded && typeof kvGet === "function") {
    persistedDismissLoaded = true;
    kvGet("ui", {}).then((ui) => {
      if (ui && ui.dismissedTips && typeof ui.dismissedTips === "object") {
        sessionDismissedTips = { ...ui.dismissedTips, ...sessionDismissedTips };
        renderFinancialAdvisor(container, L, month, { onAction, onRefresh });
      }
    }).catch(() => {});
  }
  const rep = analyzeFinancialTips(L, month, todayStr());

  const refreshBuyOutput = () => {
    const out = container.querySelector("#advBuyOut");
    if (!out) return;
    const html = renderPurchaseDecisionHtml(analyzeFinancialTips(L, month, todayStr()), L, buyState);
    out.hidden = !html;
    out.innerHTML = html;
  };

  if (typeof container.addEventListener === "function" && !container.dataset.advWired) {
    container.dataset.advWired = "1";

    container.addEventListener("click", async (e) => {
      const dism = e.target.closest("[data-dismiss-tip]");
      if (dism) {
        const id = dism.dataset.dismissTip;
        const prev = sessionDismissedTips[id];
        sessionDismissedTips[id] = {
          at: Date.now(),
          level: dism.dataset.dismissLvl || "info",
          count: (+prev?.count || 0) + 1,
        };
        if (typeof kvGet === "function" && typeof kvSet === "function") {
          kvGet("ui", {}).then((ui) => kvSet("ui", {
            ...(ui || {}),
            dismissedTips: { ...((ui || {}).dismissedTips || {}), ...sessionDismissedTips },
          })).catch(() => {});
        }
        renderFinancialAdvisor(container, L, month, { onAction, onRefresh });
        return;
      }

      const spendGoalBtn = e.target.closest("[data-spend-from-goal]");
      if (spendGoalBtn) {
        const gId = spendGoalBtn.dataset.spendFromGoal;
        const gAmt = +spendGoalBtn.dataset.spendAmt || undefined;
        spendGoalBtn.disabled = true;
        try {
          await spendFromGoal(gId, { amount: gAmt, opId: newOpId() });
          buyState = { amount: "", months: 1, apr: "", goalId: "" };
          if (typeof onRefresh === "function") await onRefresh();
        } finally {
          spendGoalBtn.disabled = false;
        }
        return;
      }

      const actBtn = e.target.closest("[data-tipact]");
      if (actBtn && typeof onAction === "function") {
        onAction(actBtn.dataset.tipact);
        return;
      }

      const buyTermBtn = e.target.closest("[data-buyterm]");
      if (buyTermBtn) {
        buyState.months = Math.max(1, +buyTermBtn.dataset.buyterm || 1);
        container.querySelectorAll("[data-buyterm]").forEach((b) => {
          b.classList.toggle("on", +b.dataset.buyterm === buyState.months);
        });
        const aprWrap = container.querySelector("#advBuyAprWrap");
        if (aprWrap) aprWrap.hidden = buyState.months <= 1;
        refreshBuyOutput();
        return;
      }

      const modeBtn = e.target.closest("[data-shockmode]");
      if (modeBtn) {
        shockState.mode = modeBtn.dataset.shockmode;
        shockState.value = shockState.mode === "income" ? "30" : shockState.mode === "delay10" ? "10" : "1000";
        renderFinancialAdvisor(container, L, month, { onAction, onRefresh });
        return;
      }

      const chipBtn = e.target.closest("[data-shockchip]");
      if (chipBtn) {
        shockState.value = chipBtn.dataset.shockchip;
        const inp = container.querySelector("#advShockIn");
        if (inp) inp.value = shockState.value;
        const out = container.querySelector("#advShockOut");
        if (out) {
          const msg = simulateShockPlan(analyzeFinancialTips(L, month, todayStr()), shockState);
          out.hidden = !msg;
          out.textContent = msg;
        }
        return;
      }

      const snowBtn = e.target.closest("[data-adv-snow]");
      if (snowBtn) {
        await updateSettings({ snow: true });
        if (typeof onAction === "function") onAction("toast:snow");
        if (typeof onRefresh === "function") await onRefresh();
        return;
      }

      const billBtn = e.target.closest("[data-adv-pause]");
      if (billBtn) {
        const id = billBtn.dataset.advPause;
        const rule = (L.fixed || []).find((x) => x.id === id);
        if (rule) {
          await saveRecurring({ ...rule, paused: !rule.paused });
          if (typeof onRefresh === "function") await onRefresh();
        }
      }
    });

    container.addEventListener("change", async (e) => {
      if (e.target && e.target.id === "advCrisisSwitch") {
        await updateSettings({ crisisMode: !!e.target.checked });
        if (typeof onRefresh === "function") await onRefresh();
      } else if (e.target && e.target.id === "advBuyGoal") {
        buyState.goalId = e.target.value || "";
        refreshBuyOutput();
      }
    });

    container.addEventListener("input", (e) => {
      if (e.target && e.target.id === "advBuyIn") {
        buyState.amount = e.target.value;
        refreshBuyOutput();
      } else if (e.target && e.target.id === "advBuyApr") {
        buyState.apr = e.target.value;
        refreshBuyOutput();
      } else if (e.target && e.target.id === "advShockIn") {
        shockState.value = e.target.value;
        const out = container.querySelector("#advShockOut");
        if (out) {
          const msg = simulateShockPlan(analyzeFinancialTips(L, month, todayStr()), shockState);
          out.hidden = !msg;
          out.textContent = msg;
        }
      }
    });
  }

  const runwayTxt = rep.runwayDays != null
    ? `${t("advRunwayDays").replace("#", String(rep.runwayDays))} ${t("advRunwayMths").replace("#", String(rep.runwayMonths))}`
    : t("advRunwayZero");
  const runwayColor = rep.runwayDays == null ? "var(--mu)" : rep.runwayDays >= 90 ? "var(--ok)" : rep.runwayDays >= 30 ? "var(--or)" : "var(--er)";

  const cf = rep.sci?.cashFlow;
  const vol = rep.sci?.volatility;
  const volKey = vol?.stabilityClass === "volatile"
    ? "sciVolHigh"
    : vol?.stabilityClass === "moderate"
      ? "sciVolMod"
      : vol?.stabilityClass === "stable"
        ? "sciVolStable"
        : "sciVolFew";
  const volLine = vol ? t(volKey).replace("#", String(vol.cvPct ?? 0)) : "";

  const cfLine = cf
    ? (cf.firstDeficitDate
      ? t("sciCashCrunch").replace("#", cf.firstDeficitDate).replace("$", fmt(Math.abs(cf.lowestBalance)))
      : t("sciCashSafe").replace("#", fmt(cf.lowestBalance)).replace("$", cf.lowestDate))
    : "";

  const hl = rep.sci?.hl;
  const adeqBand = hl?.adequacyBand || "none";
  const adeqKey = adeqBand === "deficit" ? "adeqDeficit" : adeqBand === "tight" ? "adeqTight" : adeqBand === "moderate" ? "adeqModerate" : adeqBand === "comfortable" ? "adeqComfortable" : "none";
  const adeqCol = adeqBand === "deficit" ? "var(--er)" : adeqBand === "tight" ? "var(--or)" : adeqBand === "moderate" || adeqBand === "comfortable" ? "var(--ok)" : "var(--mu)";
  const adeqTxt = hl?.adequacyRatio != null ? `${hl.adequacyRatio.toFixed(1)}x · ${t(adeqKey)}` : "—";
  const livingFloorTxt = hl?.living ? `${fmt(hl.living.monthlyFloor)} (${fmt(hl.living.dailyFloor)}/${t("days")})` : "—";

  const lvl1Html = `
    <div class="adv-sec">
      <div class="adv-sec-tag">${esc(t("advLvl1"))}${rep.isEarlyCycle ? ` · <span class="pill-badge">${esc(t("earlyCycleBadge"))}</span>` : ""}${hl?.isInitialEstimate ? ` · <span class="pill-badge">${esc(t("estInitialBadge"))}</span>` : ""}</div>
      <div class="card adv-hero is-${esc(rep.status)}">
        <div class="tips-hd">
          <h2 style="margin:0">${esc(t("advTitle"))}</h2>
          ${rep.score != null ? `<span class="tips-score is-${esc(rep.status)} nm">${esc(t("tipsScoreLbl"))}: <b>${rep.score}/100</b></span>` : ""}
        </div>
        ${rep.daily?.isStructuralDeficit ? `
          <div class="living-deficit-box">
            <b>🛑 ${esc(t("livingDeficitBadge"))}</b>
            <div class="nm">${esc(t("livingDeficitSub").replace("#", fmt(rep.daily.shortfallMonthly)))}</div>
          </div>
        ` : ""}
        <div class="adv-kpis">
          <div class="adv-kpi">
            <small>${esc(t("advRunwayLbl"))}</small>
            <b class="nm" style="color:${runwayColor}">${esc(runwayTxt)}</b>
          </div>
          <div class="adv-kpi">
            <small>${esc(t("advLiquidLbl"))}</small>
            <b class="nm">${esc(fmt(rep.liquidAssets))}</b>
          </div>
          <div class="adv-kpi">
            <small>${esc(t("hlAdequacy"))}</small>
            <b class="nm" style="color:${adeqCol}">${esc(adeqTxt)}</b>
          </div>
          <div class="adv-kpi">
            <small>${esc(t("livingFloorTitle"))}</small>
            <b class="nm">${esc(livingFloorTxt)}</b>
          </div>
        </div>
        ${cf ? `
          <div class="sci-band ${cf.firstDeficitDate ? "is-warn" : ""}">
            <div><b>📅 ${esc(t("sciCash30T"))}</b> · <span class="nm">${esc(cfLine)}</span></div>
            ${cf.upcomingBills14 > 0 ? `<div class="mu nm">${esc(t("sciBills14").replace("#", fmt(cf.upcomingBills14)))}</div>` : ""}
            <div class="mu nm">📊 ${esc(volLine)}</div>
          </div>
        ` : ""}
        <div class="adv-crisis-box${rep.crisisActive ? " is-on" : ""}">
          <label class="sw" for="advCrisisSwitch">
            <input type="checkbox" id="advCrisisSwitch"${rep.crisisActive ? " checked" : ""}>
            <b>${esc(t("advCrisisToggle"))}</b>
          </label>
          <div class="mu">${esc(t(rep.crisisSuggested && !rep.crisisActive ? "advCrisisSuggest" : "advCrisisDesc"))}</div>
          ${(rep.crisisActive || rep.crisisSuggested) ? `
            <div class="adv-survival-pill">
              <span>🛡️ ${esc(t("advSurvivalDay"))}</span>
              <b class="nm" style="color:var(--pr)">${esc(fmt(rep.survivalDaily))}</b>
            </div>
          ` : ""}
        </div>
      </div>
    </div>
  `;

  const scenAndCelHtml = (rep.celebrations.length || rep.scenarios.length) ? `
    <div class="adv-sec">
      <div class="card">
        <div class="tips-list">
          ${rep.celebrations.map((c) => renderTipCardHtml({ ...c, level: "ok" })).join("")}
          ${rep.scenarios.map((s) => renderTipCardHtml({ ...s, level: "info" })).join("")}
        </div>
      </div>
    </div>
  ` : "";

  const lvl2Html = `
    <div class="adv-sec">
      <div class="adv-sec-tag">${esc(t("advLvl2"))} (${rep.tips.length}/${ADVISOR_CONSTANTS.maxAdvisorMessages})</div>
      <div class="card">
        ${rep.tips.length
          ? `<div class="tips-list">${rep.tips.map(renderTipCardHtml).join("")}</div>`
          : `<div class="mu">${esc(t("advNoUrgent"))}</div>`}
      </div>
    </div>
  `;

  const ratios = rep.sci?.ratios;
  const dtiClass = ratios?.dtiBand || "none";
  const dtiTextKey = ratios?.dtiBand === "er" ? "sciDtiCrit" : ratios?.dtiBand === "wa" ? "sciDtiWarn" : "sciDtiSafe";
  const structCardHtml = ratios?.applicable ? `
    <div class="card" style="margin-top:10px">
      <h3 style="margin-top:0">⚖️ ${esc(t("sciStructT"))}${ratios.isEarlyCycle ? ` <span class="pill-badge">${esc(t("earlyCycleBadge"))}</span>` : ""}</h3>
      <div class="sci-bar" aria-hidden="true">
        <span class="sci-seg-needs" style="width:${Math.min(100, ratios.needsPct)}%"></span>
        <span class="sci-seg-wants" style="width:${Math.min(100, ratios.wantsPct)}%"></span>
        <span class="sci-seg-save" style="width:${Math.min(100, ratios.savingsPct)}%"></span>
      </div>
      <div class="sci-legend nm">
        <span><i class="dot needs"></i>${esc(t("sciNeeds"))}: <b>${Math.round(ratios.needsPct)}%</b></span>
        <span><i class="dot wants"></i>${esc(t("sciWants"))}: <b>${Math.round(ratios.wantsPct)}%</b></span>
        <span><i class="dot save"></i>${esc(t("sciSaveDebt"))}: <b>${Math.round(ratios.savingsPct)}%</b></span>
      </div>
      ${ratios.debtDtiPct != null ? `
        <div class="sci-dti-row is-${esc(dtiClass)} nm">
          <span>${esc(t("sciDtiLbl"))}: <b>${ratios.debtDtiPct}%</b></span>
          <small>${esc(t(dtiTextKey))}</small>
        </div>
      ` : ""}
      ${ratios.weeklyTrimTarget > 1 ? `<div class="mu nm" style="margin-top:6px;font-size:.79rem">${esc(t("sciTrimWhy").replace("#", fmt(ratios.weeklyTrimTarget)))}</div>` : ""}
    </div>
  ` : "";

  const activeGoalsList = (L.goals || []).filter((g) => !g.done && (+g.saved || 0) > 0);
  const buyHtml = renderPurchaseDecisionHtml(rep, L, buyState);
  const buyCardHtml = `
    <div class="card">
      <h3 style="margin-top:0">🛒 ${esc(t("sciBuyT"))}</h3>
      <div class="mu" style="margin-bottom:8px">${esc(t("sciBuySub"))}</div>
      <input id="advBuyIn" type="number" min="1" step="1" inputmode="decimal"
        placeholder="${esc(t("sciBuyAmtPh"))}" value="${esc(buyState.amount)}">
      ${activeGoalsList.length ? `
        <select id="advBuyGoal" style="margin-top:6px">
          <option value="">${esc(t("sciBuyNoGoal"))}</option>
          ${activeGoalsList.map((g) => `<option value="${esc(g.id)}"${buyState.goalId === g.id ? " selected" : ""}>🎯 ${esc(g.name)} (${esc(fmt(g.saved || 0))})</option>`).join("")}
        </select>
      ` : ""}
      <div class="adv-chips" style="margin-top:8px">
        <button type="button" class="${buyState.months === 1 ? "on" : ""}" data-buyterm="1">${esc(t("sciBuyCash"))}</button>
        ${[3, 6, 12].map((m) => `<button type="button" class="${buyState.months === m ? "on" : ""}" data-buyterm="${m}">${esc(t("sciBuyInst").replace("#", String(m)))}</button>`).join("")}
      </div>
      <div id="advBuyAprWrap" style="margin-top:6px"${buyState.months <= 1 ? " hidden" : ""}>
        <input id="advBuyApr" type="number" min="0" max="100" step="0.5" inputmode="decimal" placeholder="${esc(t("sciBuyAprPh"))}" value="${esc(buyState.apr)}">
      </div>
      <div id="advBuyOut"${buyHtml ? "" : " hidden"}>${buyHtml}</div>
    </div>
  `;

  const shockMsg = simulateShockPlan(rep, shockState);
  const shockChips = shockState.mode === "income" ? ["20", "30", "50", "100"] : shockState.mode === "delay10" ? ["10"] : ["500", "1500", "3000", "5000"];

  const debtMath = rep.debtRescue?.math;
  const debtHtml = rep.debtRescue ? `
    <div class="card" style="margin-top:10px">
      <h3 style="margin-top:0">💳 ${esc(t("advDebtRescueT"))}</h3>
      <p class="mu" style="margin:0 0 6px">${esc(
        t("advDebtBestSnow")
          .replace("#", rep.debtRescue.snowFirst.name)
          .replace("$", String(rep.debtRescue.snowMonths ?? "—"))
      )}</p>
      ${rep.debtRescue.hasAprDiff && rep.debtRescue.avalFirst.id !== rep.debtRescue.snowFirst.id ? `
        <p class="mu" style="margin:0 0 6px">${esc(t("advDebtBestAval").replace("#", rep.debtRescue.avalFirst.name))}</p>
      ` : ""}
      ${debtMath && debtMath.interestSaved > 0 ? `
        <p style="margin:0 0 6px;font-size:.81rem;color:var(--pr);font-weight:700">${esc(
          t(debtMath.recommended === "avalanche" ? "sciDebtSave" : "sciDebtSnowMatch")
            .replace("#", fmt(debtMath.interestSaved))
        )}</p>
      ` : ""}
      ${rep.debtRescue.monthsSaved > 0 ? `
        <p style="margin:0 0 8px;font-size:.82rem;color:var(--ok);font-weight:700">${esc(
          t("advDebtBoost")
            .replace("#", fmt(rep.debtRescue.boostAmt))
            .replace("$", String(rep.debtRescue.boostMonths))
        )}</p>
      ` : ""}
      <div class="bar" style="margin:0">
        ${!rep.debtRescue.snowEnabled ? `<button type="button" class="btn" data-adv-snow="1">${esc(t("advDebtApplySnow"))}</button>` : ""}
        <button type="button" class="btn g" data-tipact="tab:d">${esc(t("tipActDebts"))}</button>
      </div>
    </div>
  ` : "";

  const billsRows = rep.billsAudit.items.slice(0, 6);
  const billsHtml = `
    <div class="card" style="margin-top:10px">
      <h3 style="margin-top:0">🧾 ${esc(t("advBillsT"))}</h3>
      <div class="mu" style="margin-bottom:8px">${esc(t("advBillsSub"))}</div>
      ${rep.billsAudit.pauseableMonthly > 0 ? `
        <div class="al" style="margin-bottom:8px">💡 ${esc(
          t("advBillsSave")
            .replace("#", fmt(rep.billsAudit.pauseableMonthly))
            .replace("$", String(rep.billsAudit.extraRunwayDays))
        )}</div>
      ` : ""}
      ${billsRows.length ? billsRows.map((b) => `
        <div class="adv-bill-row" style="${b.paused ? "opacity:.6" : ""}">
          <div style="min-width:0">
            <b>${esc(b.name)}</b> <span class="pill-badge">${esc(t(b.isOptional ? "advBillsOpt" : "advBillsEss"))}</span>
            <div class="mu nm">${esc(fmt(b.monthly))} / ${esc(t("month"))}</div>
          </div>
          <button type="button" class="btn ${b.paused ? "" : "g"}" data-adv-pause="${esc(b.id)}">${esc(t(b.paused ? "advBillsResume" : "advBillsPause"))}</button>
        </div>
      `).join("") : `<div class="mu">${esc(t("advBillsNone"))}</div>`}
    </div>
  `;

  const lvl3Html = `
    <div class="adv-sec">
      <div class="adv-sec-tag">${esc(t("advLvl3"))}</div>
      ${buyCardHtml}
      ${structCardHtml}
      <div class="card" style="margin-top:10px">
        <h3 style="margin-top:0">🧮 ${esc(t("advShockT"))}</h3>
        <div class="mu" style="margin-bottom:6px">${esc(t("advShockSub"))}</div>
        <div class="adv-chips">
          <button type="button" class="${shockState.mode === "expense" ? "on" : ""}" data-shockmode="expense">${esc(t("advShockExp"))}</button>
          <button type="button" class="${shockState.mode === "income" ? "on" : ""}" data-shockmode="income">${esc(t("advShockInc"))}</button>
          <button type="button" class="${shockState.mode === "delay10" ? "on" : ""}" data-shockmode="delay10">${esc(t("advShockDelay10"))}</button>
        </div>
        <div class="adv-shock-grid">
          <input id="advShockIn" type="number" min="1" step="1" inputmode="decimal"
            placeholder="${esc(t(shockState.mode === "income" ? "advShockPctPh" : "advShockAmtPh"))}"
            value="${esc(shockState.value)}"${shockState.mode === "delay10" ? " hidden" : ""}>
          <div class="adv-chips" style="margin:0">
            ${shockChips.map((v) => `<button type="button" data-shockchip="${v}">${shockState.mode === "income" ? `-${v}%` : shockState.mode === "delay10" ? dayTxt(Number(v)) : v}</button>`).join("")}
          </div>
        </div>
        <div class="adv-shock-out" id="advShockOut"${shockMsg ? "" : " hidden"}>${esc(shockMsg)}</div>
      </div>
      ${debtHtml}
      ${billsHtml}
    </div>
  `;

  const rm = rep.roadmap;
  const steps = [
    { n: 1, done: rm.step1Done, cur: rm.currentStep === 1 && !rm.step1Done, title: t("advStep1T"), body: t("advStep1B") },
    { n: 2, done: rm.step2Done, cur: rm.currentStep === 2 && !rm.step2Done, title: t("advStep2T"), body: t("advStep2B") },
    { n: 3, done: rm.step3Done, cur: rm.currentStep === 3 && !rm.step3Done, title: t("advStep3T"), body: t("advStep3B") },
  ];
  const lvl4Html = `
    <div class="adv-sec">
      <div class="adv-sec-tag">${esc(t("advLvl4"))}</div>
      <div class="card">
        <div class="adv-roadmap">
          ${steps.map((s) => `
            <div class="adv-step${s.done ? " is-done" : s.cur ? " is-cur" : ""}">
              <span class="adv-step-num">${s.done ? "✓" : s.n}</span>
              <div>
                <b style="display:block;font-size:.88rem">${esc(s.title)}</b>
                <span class="mu" style="font-size:.79rem">${esc(s.body)}</span>
              </div>
            </div>
          `).join("")}
        </div>
      </div>
    </div>
  `;

  const lvl5Html = rep.growthTips.length ? `
    <div class="adv-sec">
      <div class="adv-sec-tag">${esc(t("advLvl5"))}</div>
      <div class="card">
        <div class="tips-list">${rep.growthTips.map(renderTipCardHtml).join("")}</div>
      </div>
    </div>
  ` : "";

  container.innerHTML = `${lvl1Html}${scenAndCelHtml}${lvl2Html}${lvl3Html}${lvl4Html}${lvl5Html}`;
}

export function renderFinancialTips(container, L, month, opts) {
  return renderFinancialAdvisor(container, L, month, opts);
}
