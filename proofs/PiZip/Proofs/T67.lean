import Mathlib.Tactic
import Mathlib.Analysis.SpecialFunctions.ExpDeriv
import PiZip.Statements.R2

/-!
Machine-checked, complete Lean 4 proofs of the v0.6 theorems in PiZip/Statements/R2.lean.
-/

namespace PiZip

theorem T6_i_suffix_dominance_proof : T6_i_suffix_dominance := by
  intro r w P D A x_min call hrw hP hx hxA
  have hwr : 0 < w - r := sub_pos.mpr hrw
  unfold rewriteK
  constructor
  · have hmul : 0 ≤ (w - r) * (P * x_min) := mul_nonneg (le_of_lt hwr) (mul_nonneg hP hx)
    nlinarith
  · intro hPpos hxpos
    have hmul : 0 < (w - r) * (P * x_min) := mul_pos hwr (mul_pos hPpos hxpos)
    nlinarith

theorem T6_ii_topkis_mp_proof : T6_ii_topkis_mp := by
  intro U D1 D2 G1 G2 P1 P2 hU hP1 hP12 h1 h2
  have hPdiff : 0 < P2 - P1 := sub_pos.mpr hP12
  have hsum : 0 ≤ (P2 - P1) * (G1 - G2) := by linarith
  have hG : G2 ≤ G1 := by
    by_contra hlt
    push_neg at hlt
    have hneg : (P2 - P1) * (G1 - G2) < 0 := mul_neg_of_pos_of_neg hPdiff (sub_neg.mpr hlt)
    linarith
  have hUge : U D2 ≤ U D1 := by
    have hP1G : 0 ≤ P1 * (G1 - G2) := mul_nonneg hP1 (sub_nonneg.mpr hG)
    linarith
  by_contra hDlt
  push_neg at hDlt
  have hUlt : U D1 < U D2 := hU hDlt
  linarith

theorem T6_iii_quantum_floor_proof : T6_iii_quantum_floor := by
  intro r w P _D A U U_q _call gain hrw hP _hUq hUqU _hUA hpay
  unfold rewriteK at hpay ⊢
  have hwr : 0 ≤ w - r := sub_nonneg.mpr hrw
  have hUdiff : 0 ≤ U - U_q := sub_nonneg.mpr hUqU
  have hmul : 0 ≤ (w - r) * (P * (U - U_q)) := mul_nonneg hwr (mul_nonneg hP hUdiff)
  linarith

theorem T7_i_competing_risks_sign_proof : T7_i_competing_risks_sign := by
  intro r w g T q0 hr hrw hg hT hq0 _hq1
  have hwr : 0 < w - r := sub_pos.mpr hrw
  have hnum : 0 < 2 * g * (w - r) * T := by positivity
  have hreff_gt : r < r + q0 * (w - r) := by
    have : 0 < q0 * (w - r) := mul_pos hq0 hwr
    linarith
  have hdiv : 2 * g * (w - r) * T / (r + q0 * (w - r)) < 2 * g * (w - r) * T / r :=
    div_lt_div_of_pos_left hnum hr hreff_gt
  exact Real.sqrt_lt_sqrt (by positivity) hdiv

private lemma log_quad_le (t : ℝ) (ht : 0 ≤ t) : Real.log (1 + t + t ^ 2 / 2) ≤ t := by
  have hpos : 0 < 1 + t + t ^ 2 / 2 := by positivity
  rw [Real.log_le_iff_le_exp hpos]
  have h := Real.sum_le_exp_of_nonneg ht 3
  simp [Finset.sum_range_succ, Nat.factorial] at h
  linarith

private lemma log_quad_nonneg (t : ℝ) (ht : 0 ≤ t) : 0 ≤ Real.log (1 + t + t ^ 2 / 2) := by
  apply Real.log_nonneg
  nlinarith

theorem T7_ii_catoni_influence_proof : T7_ii_catoni_influence := by
  refine ⟨?_, ?_, ?_⟩
  · simp [catoniPsi]
  · intro u
    unfold catoniPsi
    rcases lt_trichotomy u 0 with hneg | rfl | hpos
    · have h1 : ¬ (0 ≤ u) := not_le.mpr hneg
      have h2 : 0 ≤ -u := le_of_lt (neg_pos.mpr hneg)
      simp [h1, h2]
    · simp
    · have h1 : 0 ≤ u := le_of_lt hpos
      have h2 : ¬ (0 ≤ -u) := by linarith
      simp [h1, h2]
  · intro u
    unfold catoniPsi
    by_cases hu : 0 ≤ u
    · simp only [hu, ↓reduceIte, abs_of_nonneg hu, abs_of_nonneg (log_quad_nonneg u hu)]
      exact log_quad_le u hu
    · have hneg : u < 0 := lt_of_not_ge hu
      have hnu : 0 ≤ -u := by linarith
      simp only [hu, ↓reduceIte, abs_neg, abs_of_neg hneg, abs_of_nonneg (log_quad_nonneg (-u) hnu)]
      exact log_quad_le (-u) hnu

-- Non-vacuity witnesses showing every theorem's hypotheses are simultaneously satisfiable.
theorem T6_i_suffix_dominance_nonvacuous :
    ∃ (r w P D A x_min call : ℝ), r < w ∧ 0 ≤ P ∧ 0 ≤ x_min ∧ x_min ≤ A ∧ 0 < P ∧ 0 < x_min :=
  ⟨0.1, 1.25, 1, 20000, 40000, 15000, 0, by norm_num⟩

theorem T6_ii_topkis_mp_nonvacuous :
    ∃ (U : ℝ → ℝ) (D1 D2 G1 G2 P1 P2 : ℝ),
      StrictMono U ∧ 0 ≤ P1 ∧ P1 < P2 ∧
      U D1 - P1 * G1 ≥ U D2 - P1 * G2 ∧ U D2 - P2 * G2 ≥ U D1 - P2 * G1 :=
  ⟨id, 10, 5, 10, 0, 0, 1, strictMono_id, by norm_num⟩

theorem T6_iii_quantum_floor_nonvacuous :
    ∃ (r w P D A U U_q call gain : ℝ),
      r ≤ w ∧ 0 ≤ P ∧ 0 ≤ U_q ∧ U_q ≤ U ∧ U ≤ A ∧ gain ≥ rewriteK r w P D (A - U_q) call :=
  ⟨0.1, 1.25, 1, 20000, 40000, 15000, 14872, 0, 50000, by unfold rewriteK; norm_num⟩

theorem T7_i_competing_risks_sign_nonvacuous :
    ∃ (r w g T q0 : ℝ), 0 < r ∧ r < w ∧ 0 < g ∧ 0 < T ∧ 0 < q0 ∧ q0 < 1 :=
  ⟨0.0584, 1, 2500, 40000, 0.15, by norm_num⟩

theorem T7_ii_catoni_influence_nonvacuous :
    ∃ u : ℝ, u ≠ 0 ∧ |catoniPsi u| ≤ |u| :=
  ⟨1, by norm_num, T7_ii_catoni_influence_proof.2.2 1⟩

end PiZip
