#!/usr/bin/env python3
"""Nexus General Insurance の架空の会議資料を作る。

数字はすべてここで計算し、AI には渡すだけにする。出力は
public（ユーザーに見せる資料）と hidden（James だけが持つ情報）に分ける。
"""

import argparse
import datetime as dt
import json
import math
import pathlib
import random
import sys

COMPANY = "Nexus General Insurance"
VALUATION = "31 Dec 2025"
PRIOR_VALUATION = "31 Dec 2024"
FIRST_AY = 2018
LAST_AY = 2025
AGES = [12, 24, 36, 48, 60, 72, 84, 96]

# 経過月ごとの累積報告率（発生ベース）。最後は 1.0 に揃え、テールは置かない。
LINES = [
    {
        "name": "Commercial Motor",
        "elr": 0.66,
        "premium_2018": 118.0,
        "pattern": [0.40, 0.67, 0.82, 0.905, 0.955, 0.982, 0.994, 1.0],
        "paid_ratio": [0.42, 0.66, 0.80, 0.89, 0.945, 0.975, 0.99, 1.0],
        "duration": 1.6,
    },
    {
        "name": "Commercial Property",
        "elr": 0.58,
        "premium_2018": 96.0,
        "pattern": [0.56, 0.84, 0.935, 0.972, 0.99, 0.997, 1.0, 1.0],
        "paid_ratio": [0.38, 0.72, 0.88, 0.95, 0.98, 0.995, 1.0, 1.0],
        "duration": 1.1,
    },
    {
        "name": "General Liability",
        "elr": 0.70,
        "premium_2018": 74.0,
        "pattern": [0.20, 0.42, 0.60, 0.74, 0.845, 0.915, 0.962, 1.0],
        "paid_ratio": [0.18, 0.36, 0.52, 0.66, 0.78, 0.87, 0.94, 1.0],
        "duration": 3.4,
    },
]

TYPES = ["ultimate_movement", "cl_bf_divergence", "ifrs17"]

STEAL = {
    "ultimate_movement": [
        "Excluding the large loss, the movement is broadly in line with expectations.",
        "My recommendation is to strengthen by {amount} million, and I'll explain the driver in one sentence.",
        "The chain ladder is reacting to one diagonal, so I wouldn't rely on it for the latest years.",
        "If we release now and the claim deteriorates, we'll be explaining a reversal next quarter.",
        "The case reserve review explains most of the jump, so part of this is a timing effect.",
        "That's a fair challenge. The evidence is the paid-to-incurred ratio, which has dropped.",
        "In short: {amount} million, one clear driver, and one main risk to watch.",
        "I'd rather hold the reserve at this level until we see another quarter of data.",
    ],
    "cl_bf_divergence": [
        "At twelve months the chain ladder is very sensitive, so I'd give more weight to the BF.",
        "The gap between the two methods is mainly a reporting speed issue, not a deterioration.",
        "I'm comfortable with the BF for 2025, but I'd move to the chain ladder from 24 months.",
        "The a-priori loss ratio is out of date, because it was set before the rate reductions.",
        "If we book the BF here, we're effectively ignoring the rate cuts.",
        "Our selection sits between the two methods, and the rationale is documented.",
        "That's the key judgement, and I'd expect the auditors to focus on it.",
    ],
    "ifrs17": [
        "The decrease in the LIC is mostly a discount rate effect; claims experience is broadly flat.",
        "This is a finance effect, so it goes through insurance finance income and expense, not the insurance service result.",
        "The RA has increased because the distribution has a heavier tail, not because we changed the confidence level.",
        "The unwind is simply the passage of time on the discounted liability.",
        "On the current numbers, the 2025 fleet cohort is onerous, so we recognise a loss component.",
        "To be precise, the confidence level is unchanged at the 75th percentile.",
        "I don't have that split to hand, but I can confirm it by end of day.",
    ],
}


def r1(x):
    v = round(x, 1)
    return 0.0 if v == 0 else v


def lognormal(rng, sigma):
    return math.exp(rng.gauss(-0.5 * sigma * sigma, sigma))


def make_book(rng, line, ay_shocks=None):
    """発生ベースの累積三角形を作る。ay_shocks は {AY: 真の最終損害の倍率}。"""
    ay_shocks = ay_shocks or {}
    growth = rng.uniform(0.035, 0.065)
    book = []
    for i, ay in enumerate(range(FIRST_AY, LAST_AY + 1)):
        premium = line["premium_2018"] * (1 + growth) ** i * lognormal(rng, 0.02)
        ultimate = premium * line["elr"] * lognormal(rng, 0.05) * ay_shocks.get(ay, 1.0)
        n_dev = LAST_AY - ay + 1
        cum, prev_p, running = [], 0.0, 0.0
        for k in range(n_dev):
            p = line["pattern"][k]
            running += ultimate * (p - prev_p) * lognormal(rng, 0.08)
            prev_p = p
            cum.append(running)
        book.append({"ay": ay, "premium": premium, "true_ult": ultimate, "inc": cum})
    return book


def ldfs(rows):
    """体積加重の段階係数。各行は累積値のリスト（短い行もある）。"""
    factors = []
    for k in range(len(AGES) - 1):
        num = sum(r[k + 1] for r in rows if len(r) > k + 1)
        den = sum(r[k] for r in rows if len(r) > k + 1)
        factors.append(num / den if den else 1.0)
    return factors


def cdfs(factors):
    out = [1.0] * len(AGES)
    for k in range(len(AGES) - 2, -1, -1):
        out[k] = out[k + 1] * factors[k]
    return out


def chain_ladder(rows):
    cdf = cdfs(ldfs(rows))
    return [r[-1] * cdf[len(r) - 1] for r in rows], cdf


def triangle_table(book, key="inc"):
    cols = ["AY"] + [f"{a}m" for a in AGES]
    rows = []
    for b in book:
        vals = [r1(v) for v in b[key]]
        rows.append([b["ay"]] + vals + [""] * (len(AGES) - len(vals)))
    return {"title": "Incurred claims triangle (USD m, cumulative)", "columns": cols, "rows": rows}


def ultimate_movement(rng, line):
    book = make_book(rng, line)
    driver = rng.choice(["large_loss", "case_strengthening", "inflation"])

    clean = [list(b["inc"]) for b in book]
    current = [list(b["inc"]) for b in book]
    large = None
    if driver == "large_loss":
        target = LAST_AY - 1
        large = r1(rng.uniform(6.5, 10.5))
        current[target - FIRST_AY][-1] += large
    elif driver == "case_strengthening":
        uplift = rng.uniform(0.22, 0.32)
        for ay in range(LAST_AY - 5, LAST_AY):
            row = current[ay - FIRST_AY]
            case_reserve = row[-1] * (1 - line["paid_ratio"][len(row) - 1])
            row[-1] += case_reserve * uplift
    else:
        uplift = rng.uniform(0.07, 0.11)
        for ay in range(FIRST_AY, LAST_AY):
            row = current[ay - FIRST_AY]
            if len(row) >= 2:
                inc_last = row[-1] - row[-2]
                row[-1] += inc_last * uplift
            else:
                row[-1] *= 1 + uplift

    prior_rows = [r[:-1] for r in current[:-1]]
    prior_ult, _ = chain_ladder(prior_rows)
    cur_ult, cur_cdf = chain_ladder(current)
    clean_ult, _ = chain_ladder(clean)

    table_rows = []
    total_move = 0.0
    for i, b in enumerate(book):
        prior = prior_ult[i] if i < len(prior_ult) else None
        move = cur_ult[i] - prior if prior is not None else None
        if move is not None:
            total_move += move
        table_rows.append([
            b["ay"], r1(b["premium"]),
            r1(prior) if prior is not None else "new",
            r1(cur_ult[i]),
            r1(move) if move is not None else "",
            f"{cur_ult[i] / b['premium'] * 100:.1f}%",
        ])
    driver_effect = sum(cur_ult[:-1]) - sum(clean_ult[:-1])
    underlying = total_move - driver_effect
    total_move = r1(total_move)

    public = {
        "headline": f"{line['name']}: incurred chain ladder ultimates for AY{FIRST_AY}-{LAST_AY - 1} are {'up' if total_move >= 0 else 'down'} USD {abs(total_move)}m against the year-end 2024 review.",
        "tables": [
            {
                "title": f"Ultimate movement by accident year (USD m), {PRIOR_VALUATION} vs {VALUATION}",
                "columns": ["AY", "Earned premium", "Prior ultimate", "Current CL ultimate", "Movement", "Current LR"],
                "rows": table_rows,
            },
            triangle_table([{**b, "inc": current[i]} for i, b in enumerate(book)]),
        ],
        "ask": "Recommend the reserve position for the Q4 Reserving Committee: strengthen, release or hold, and by how much.",
    }

    if driver == "large_loss":
        net_retention = 5.0
        facts = [
            f"A single large loss of USD {large}m was notified in November 2025 on AY{LAST_AY - 1} (a multi-vehicle accident).",
            f"The chain ladder develops that loss further: it alone adds about USD {r1(driver_effect)}m to the ultimates. Excluding it, the movement is USD {r1(underlying)}m.",
            f"The claims team says the case reserve for that claim is a full estimate; it should not be developed further.",
            f"There is an excess-of-loss reinsurance treaty with a retention of USD {net_retention}m per event, so the net cost of the claim is capped at USD {net_retention}m.",
        ]
        new_data = {
            "title": "Claims update this morning",
            "lines": [
                f"Large loss case reserve increased from USD {large}m to USD {r1(large + 2.0)}m (third-party bodily injury).",
                f"Reinsurance recovery above USD {net_retention}m confirmed by the reinsurer.",
            ],
        }
        decision = "How much to strengthen on a gross and a net basis, with the large loss treated separately from the chain ladder."
        points = [
            "Separate the large loss from the attritional movement.",
            "Do not chain-ladder the large loss; take it at case estimate (plus any update).",
            f"Attritional movement is about USD {r1(underlying)}m; the large loss is capped at USD {net_retention}m net.",
            "Give one number, one driver, one risk.",
        ]
    elif driver == "case_strengthening":
        paid_move = r1(underlying + driver_effect * 0.3)
        facts = [
            "The claims department completed a review of open case reserves in Q3 2025 and increased reserves on older open claims.",
            f"About USD {r1(driver_effect)}m of the incurred movement comes from the case reserve review being developed by the chain ladder.",
            f"Paid claims have not accelerated. The paid chain ladder shows a movement of only about USD {paid_move}m.",
            "Claim counts and average paid per claim are stable.",
        ]
        new_data = {
            "title": "Paid triangle results",
            "lines": [
                f"Paid chain ladder movement vs year-end 2024: USD {paid_move}m.",
                "Paid-to-incurred ratio at 36 months: 0.83 last year, 0.76 this year.",
            ],
        }
        decision = "Whether to book the incurred movement or something closer to the paid view, and by how much."
        points = [
            "Recognise the case reserve review as a change in case reserving practice.",
            "Point to the paid-to-incurred ratio as the evidence.",
            "Do not simply develop strengthened cases with old development factors.",
            "Recommend a booked number between paid and incurred, with a reason.",
        ]
    else:
        facts = [
            "Claim severity rose across all accident years in 2025: repair parts and labour costs (motor) and settlement values (liability).",
            "Claim frequency is flat. The movement is a severity effect, not a frequency effect.",
            f"About USD {r1(driver_effect)}m of the movement comes from the inflation uplift on the latest diagonal.",
            "The pricing team has not yet allowed for this level of inflation in 2026 rates.",
        ]
        new_data = {
            "title": "Frequency and severity split, calendar year 2025",
            "lines": [
                "Reported claim counts: -1.8% year on year.",
                "Average incurred per claim: +9.4% year on year.",
            ],
        }
        decision = "How much to strengthen, and whether to flag the inflation to pricing and to the board."
        points = [
            "Identify severity as the driver; frequency is flat.",
            "Strengthening is justified because the deterioration is real, not a reporting change.",
            "Flag the inflation assumption for pricing and for the next ultimate review.",
            "One number, one driver, one risk.",
        ]

    premise = rng.choice([
        "The CFO has just messaged: the combined ratio target is under pressure and he would prefer a release, or at least no strengthening this quarter.",
        "The Reserving Committee has been moved to 9am tomorrow. James now needs the recommendation in two sentences he can read out.",
    ])
    return book, driver, public, facts, new_data, premise, decision, points, {"amount": f"{max(0.5, r1(underlying)):.1f}"}


def cl_bf_divergence(rng, line):
    driver = rng.choice(["faster_reporting", "rate_cuts"])
    shocks = {}
    rate_change = 0.0
    if driver == "rate_cuts":
        rate_change = -rng.uniform(0.07, 0.10)
        shocks = {LAST_AY - 1: 1 / (1 + rate_change * 0.55), LAST_AY: 1 / (1 + rate_change)}
    book = make_book(rng, line, shocks)
    rows = [list(b["inc"]) for b in book]
    if driver == "faster_reporting":
        speed = {LAST_AY - 1: rng.uniform(1.10, 1.16), LAST_AY: rng.uniform(1.22, 1.32)}
        for ay, f in speed.items():
            rows[ay - FIRST_AY][-1] *= f

    cl_ult, cdf = chain_ladder(rows)
    elr = line["elr"]
    table_rows = []
    gap_recent = []
    for i, b in enumerate(book):
        k = len(rows[i]) - 1
        pct = 1 / cdf[k]
        bf = rows[i][-1] + b["premium"] * elr * (1 - pct)
        diff = cl_ult[i] - bf
        if b["ay"] >= LAST_AY - 1:
            gap_recent.append((b["ay"], r1(cl_ult[i]), r1(bf), r1(diff)))
        table_rows.append([
            b["ay"], r1(b["premium"]), f"{pct * 100:.0f}%", r1(rows[i][-1]),
            r1(cl_ult[i]), r1(bf), r1(diff),
        ])

    public = {
        "headline": f"{line['name']}: chain ladder and BF diverge for the two latest accident years (a-priori loss ratio {elr * 100:.0f}%).",
        "tables": [
            {
                "title": f"Chain ladder vs Bornhuetter-Ferguson at {VALUATION} (USD m)",
                "columns": ["AY", "Earned premium", "% developed", "Incurred to date", "CL ultimate", "BF ultimate", "CL - BF"],
                "rows": table_rows,
            },
            triangle_table([{**b, "inc": rows[i]} for i, b in enumerate(book)]),
        ],
        "ask": f"Select the method and the booked ultimate for AY{LAST_AY - 1} and AY{LAST_AY}.",
    }

    g = {ay: (cl, bf, d) for ay, cl, bf, d in gap_recent}
    if driver == "faster_reporting":
        facts = [
            "A new online claims portal went live in January 2024. Average notification lag fell from 41 to 23 days.",
            f"Claims are being reported earlier, not more claims overall. The chain ladder treats early reporting as deterioration, so it overstates AY{LAST_AY} (CL {g[LAST_AY][0]} vs BF {g[LAST_AY][1]}).",
            "Average incurred per reported claim is flat.",
            "The development pattern for 2024 onwards should be expected to be faster than the historical factors.",
        ]
        new_data = {
            "title": "Claim counts reported at 12 months",
            "lines": [
                f"AY{LAST_AY - 2}: 1,840   AY{LAST_AY - 1}: 2,310   AY{LAST_AY}: 2,290",
                "Average incurred per claim at 12 months: about USD 9.1k in all three years.",
            ],
        }
        decision = f"BF (or a blend leaning to BF) for AY{LAST_AY - 1}-{LAST_AY}, and a plan to re-examine the development pattern."
        points = [
            "Name the reporting speed change as the cause of the gap.",
            "Use the claim counts and flat average incurred as evidence.",
            "Prefer BF at low maturity; revisit the pattern rather than trusting old factors.",
            "Say what would change the view next quarter.",
        ]
    else:
        facts = [
            f"Cumulative premium rate change from 2023 to 2025 is {rate_change * 100:.1f}%, with no change in cover or exposure.",
            f"The a-priori loss ratio of {elr * 100:.0f}% was set before the rate reductions, so BF understates AY{LAST_AY} (CL {g[LAST_AY][0]} vs BF {g[LAST_AY][1]}).",
            "Reporting speed is unchanged. The chain ladder signal is a genuine deterioration in loss ratio.",
            f"A rate-adjusted a-priori would be about {elr / (1 + rate_change) * 100:.0f}% for AY{LAST_AY}.",
        ]
        new_data = {
            "title": "Pricing note received this morning",
            "lines": [
                f"Cumulative rate change 2023 to 2025: {rate_change * 100:.1f}%.",
                "No change to policy terms, deductibles or limits.",
            ],
        }
        decision = f"Update the a-priori for the rate cuts and book closer to the CL / rate-adjusted BF for AY{LAST_AY}."
        points = [
            "Recognise that the a-priori loss ratio is stale after the rate cuts.",
            "Adjust the a-priori rather than switching blindly to CL.",
            "Quantify the rate-adjusted ELR.",
            "Flag the pricing adequacy issue.",
        ]
    premise = rng.choice([
        "The external auditor will walk through this selection next week. Any judgemental choice needs a rationale that survives a challenge.",
        f"The Regional CEO has asked whether we can book the lower of the two methods for AY{LAST_AY} to protect the 2025 result.",
    ])
    return book, driver, public, facts, new_data, premise, decision, points, {}


def ifrs17(rng, line):
    book = make_book(rng, line)
    rows = [list(b["inc"]) for b in book]
    cl_ult, _ = chain_ladder(rows)
    paid = [rows[i][-1] * line["paid_ratio"][len(rows[i]) - 1] for i in range(len(rows))]
    outstanding = sum(cl_ult[i] - paid[i] for i in range(len(rows)))

    driver = rng.choice(["rate_rise", "loss_component", "ra_increase"])
    dur = line["duration"]
    r_open = rng.uniform(0.032, 0.040)
    r_close = r_open + (rng.uniform(0.0050, 0.0075) if driver == "rate_rise" else rng.uniform(-0.0010, 0.0010))
    ra_open_pct = rng.uniform(0.055, 0.065)
    ra_close_pct = ra_open_pct + (rng.uniform(0.007, 0.010) if driver == "ra_increase" else rng.uniform(-0.002, 0.002))

    def pv(undisc, r):
        return undisc / (1 + r) ** dur

    undisc_open = outstanding * rng.uniform(0.97, 1.0)
    new_claims = book[-1]["premium"] * line["elr"] / 4
    paid_q = undisc_open * rng.uniform(0.11, 0.15)
    prior_dev = undisc_open * rng.uniform(-0.006, 0.012)
    undisc_close = undisc_open + new_claims - paid_q + prior_dev

    bel_open = pv(undisc_open, r_open)
    unwind = bel_open * r_open / 4
    bel_close_at_open_rate = pv(undisc_close, r_open)
    bel_close = pv(undisc_close, r_close)
    rate_effect = bel_close - bel_close_at_open_rate
    new_pv = pv(new_claims, r_open)
    paid_pv = paid_q
    exp_var = bel_close_at_open_rate - (bel_open + unwind + new_pv - paid_pv)

    ra_open = bel_open * ra_open_pct
    ra_close = bel_close * ra_close_pct

    parts = [
        ("Opening LIC best estimate (PV of future cash flows)", r1(bel_open)),
        ("Claims incurred in the quarter (current year)", r1(new_pv)),
        ("Claims paid", r1(-paid_pv)),
        ("Changes relating to past service (prior-year development)", r1(exp_var)),
        ("Insurance finance expense: unwind of discount", r1(unwind)),
        ("Effect of change in discount rates", r1(rate_effect)),
    ]
    closing = r1(sum(v for _, v in parts))
    parts.append(("Closing LIC best estimate", closing))
    ra_rows = [
        ["Risk adjustment (opening)", r1(ra_open), f"{ra_open_pct * 100:.1f}% of BEL"],
        ["Risk adjustment (closing)", r1(ra_close), f"{ra_close_pct * 100:.1f}% of BEL"],
    ]
    total_open = r1(bel_open + ra_open)
    total_close = r1(closing + ra_close)

    tables = [
        {
            "title": f"{line['name']}: LIC roll-forward under PAA, 30 Sep 2025 to {VALUATION} (USD m)",
            "columns": ["Item", "USD m"],
            "rows": [[k, v] for k, v in parts],
        },
        {
            "title": "Risk adjustment (confidence level: 75th percentile, unchanged)",
            "columns": ["Item", "USD m", "Note"],
            "rows": ra_rows,
        },
        {
            "title": "Discount rates (single equivalent rate)",
            "columns": ["", "30 Sep 2025", VALUATION],
            "rows": [["Discount rate", f"{r_open * 100:.2f}%", f"{r_close * 100:.2f}%"]],
        },
    ]
    headline = f"{line['name']}: total LIC including RA moves from USD {total_open}m to USD {total_close}m over Q4 2025."
    ask = "Explain the LIC movement to the CFO in two sentences, and say which parts are insurance effects and which are finance effects."

    if driver == "rate_rise":
        facts = [
            f"The discount rate rose by about {(r_close - r_open) * 10000:.0f} basis points over the quarter, reducing the LIC by USD {r1(-rate_effect)}m.",
            "That reduction is a finance effect. It goes to insurance finance income or expense (or OCI if the OCI option is used), not to the insurance service result.",
            f"Claims experience is broadly as expected: prior-year development is only USD {r1(exp_var)}m.",
            "The CFO has seen the LIC fall and believes claims experience has improved.",
        ]
        new_data = {
            "title": "Message from the CFO's office",
            "lines": [
                "\"The LIC dropped this quarter. Can we say claims experience improved in the board pack?\"",
                f"Board pack deadline: Friday.",
            ],
        }
        decision = "What the board pack should say about the LIC fall, and whether claims experience can be described as improved."
        points = [
            "Separate the discount rate effect from claims experience.",
            "State that the fall is mainly a finance effect.",
            "Do not let the board pack claim an improvement in claims experience.",
            "Mention where the effect is presented (IFIE / OCI).",
        ]
    elif driver == "loss_component":
        cohort_prem = r1(book[-1]["premium"] * 0.22)
        cr = rng.uniform(1.03, 1.06)
        lc = r1(cohort_prem * (cr - 1) * 0.5)
        facts = [
            f"A new 2025 fleet motor cohort (written premium USD {cohort_prem}m) is projected at a combined ratio of {cr * 100:.0f}%, including the RA.",
            "Facts and circumstances indicate the group is onerous, so under PAA a loss component must be assessed.",
            f"The estimated loss component for the remaining coverage is about USD {lc}m. It sits in the LRC, not the LIC.",
            "Underwriting wants to wait one more quarter before recognising anything.",
        ]
        new_data = {
            "title": "Underwriting update",
            "lines": [
                f"Fleet cohort: 3 large accounts renewed at -6% rate in Q4.",
                f"Expected combined ratio for the cohort revised to {cr * 100 + 2:.0f}%.",
            ],
        }
        decision = f"Whether to recognise a loss component of around USD {lc}m this quarter."
        points = [
            "Identify the cohort as onerous based on facts and circumstances.",
            "Recognise the loss component in the LRC now; waiting is not supported.",
            "Explain the effect on the insurance service result.",
            "Keep the LIC explanation separate.",
        ]
    else:
        facts = [
            f"The RA rose from {ra_open_pct * 100:.1f}% to {ra_close_pct * 100:.1f}% of BEL even though the confidence level is unchanged at the 75th percentile.",
            "The reason is a heavier tail in the reserve distribution after two large losses in 2025, which increased the bootstrap volatility.",
            f"In money terms the RA moved from USD {r1(ra_open)}m to USD {r1(ra_close)}m.",
            "The auditor has asked why the RA percentage moved if the method and confidence level did not change.",
        ]
        new_data = {
            "title": "Email from the external auditor",
            "lines": [
                "\"Please explain the increase in the RA percentage, given no change in confidence level or methodology.\"",
                "Response requested by tomorrow.",
            ],
        }
        decision = "How to answer the auditor: what drove the RA increase, and whether the confidence level disclosure changes."
        points = [
            "Confidence level unchanged; volatility (tail) increased.",
            "Link the change to the large losses and the reserve distribution.",
            "Show the RA in money and in percent.",
            "Keep the answer short enough for an email.",
        ]
    premise = rng.choice([
        "The CFO joins the call for the last two minutes and wants a single sentence he can repeat to the board.",
        "Group finance has just asked for the same explanation by 5pm today, in writing.",
    ])
    public = {"headline": headline, "tables": tables, "ask": ask}
    return book, driver, public, facts, new_data, premise, decision, points, {}


BUILDERS = {
    "ultimate_movement": ultimate_movement,
    "cl_bf_divergence": cl_bf_divergence,
    "ifrs17": ifrs17,
}

TITLES = {
    "ultimate_movement": "Ultimate movement and reserve position",
    "cl_bf_divergence": "Chain ladder vs BF selection",
    "ifrs17": "IFRS 17 LIC movement",
}

OPENING_HINT = {
    "ultimate_movement": "Open by saying you have the Reserving Committee soon and the ultimates moved. Ask what is driving the movement and what the user recommends.",
    "cl_bf_divergence": "Open by pointing at the gap between the two methods for the latest years and asking which one the user would book, and why.",
    "ifrs17": "Open by saying the CFO will ask about the LIC movement and asking the user to explain it to you first.",
}


def build(kind, seed):
    rng = random.Random(seed)
    if kind == "random":
        kind = rng.choice(TYPES)
    line = rng.choice(LINES)
    book, driver, public, facts, new_data, premise, decision, points, fill = BUILDERS[kind](rng, line)
    steal = rng.sample(STEAL[kind], 5)
    steal = [s.format(**fill) if "{" in s and fill else s for s in steal]
    steal = [s for s in steal if "{" not in s]
    return {
        "id": f"{kind}-{seed}",
        "type": kind,
        "driver": driver,
        "title": TITLES[kind],
        "company": COMPANY,
        "line": line["name"],
        "valuation": VALUATION,
        "seed": seed,
        "created": dt.datetime.now().isoformat(timespec="seconds"),
        "public": public,
        "hidden": {
            "opening_hint": OPENING_HINT[kind],
            "facts": [{"id": f"F{i + 1}", "text": t} for i, t in enumerate(facts)],
            "new_data": new_data,
            "premise_change": premise,
            "decision": decision,
            "strong_answer": points,
            "steal_sentences": steal,
        },
    }


def check():
    for kind in TYPES:
        for seed in range(40):
            s = build(kind, seed)
            assert s["public"]["tables"], kind
            for t in s["public"]["tables"]:
                for row in t["rows"]:
                    assert len(row) == len(t["columns"]), (kind, seed, t["title"])
            if kind == "ifrs17":
                rows = s["public"]["tables"][0]["rows"]
                body = sum(v for _, v in rows[:-1])
                assert abs(body - rows[-1][1]) < 0.051, (seed, body, rows[-1][1])
    print("ok")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--type", default="random", choices=["random"] + TYPES)
    ap.add_argument("--seed", type=int)
    ap.add_argument("--out")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()
    if args.check:
        check()
        return
    seed = args.seed if args.seed is not None else random.SystemRandom().randrange(1, 10**9)
    scenario = build(args.type, seed)
    text = json.dumps(scenario, ensure_ascii=False, indent=2)
    if args.out:
        path = pathlib.Path(args.out)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        print(str(path))
    else:
        sys.stdout.reconfigure(encoding="utf-8")
        print(text)


if __name__ == "__main__":
    main()
