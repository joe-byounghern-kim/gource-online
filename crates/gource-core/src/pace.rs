// SPDX-License-Identifier: GPL-3.0-or-later

//! A playback speed that suits the history. Not from Gource, which plays
//! every log at 10 seconds a day unless told otherwise: a year takes up to an
//! hour, and a weekend's project is over before its first beam fades.
//!
//! The speed is chosen for how long the run should take, which grows with the
//! number of commits ([`target_seconds`]), and counts a quiet stretch only
//! until auto-skip ends it, so a history of a few busy months years apart is
//! paced by those months.

const DAY: f64 = 86_400.0;

/// The shortest and the longest run aimed for, in seconds.
pub const SHORTEST: f64 = 20.0;
pub const LONGEST: f64 = 120.0;
/// How long people stay busy after a commit, before auto-skip starts to
/// count: its seconds are idle ones.
const BUSY: f64 = 1.5;
/// Bounds of the answer, in seconds per day.
const FASTEST: f64 = 1e-4;
const SLOWEST: f64 = 86_400.0;

/// Seconds a run of `commits` should take: 20 for ten commits, and 20 more
/// each time there are ten times as many, up to two minutes.
pub fn target_seconds(commits: usize) -> f64 {
    (20.0 * libm::log10(commits.max(1) as f64)).clamp(SHORTEST, LONGEST)
}

/// The seconds a day that play commits at `times` (unix seconds, in the order
/// they play) for about [`target_seconds`]. `auto_skip` is the option's value;
/// negative means auto-skip is off. `None` when all of them are at one time.
pub fn seconds_per_day(times: &[i64], auto_skip: f64) -> Option<f64> {
    // A commit dated before the one ahead of it plays at once.
    let gaps: Vec<f64> = times
        .windows(2)
        .map(|w| w[1].saturating_sub(w[0]) as f64 / DAY)
        .filter(|&gap| gap > 0.0)
        .collect();
    if gaps.is_empty() {
        return None;
    }
    let longest_wait = longest_wait(auto_skip);
    // Waiting out every quiet stretch is all a few commits can fill.
    let target = target_seconds(times.len()).min(0.8 * longest_wait * gaps.len() as f64);
    Some(fit(&gaps, longest_wait, target))
}

/// The seconds a day at which `gaps` (the days between the commits of a run)
/// pass in about `target` seconds, none of them in more than `longest_wait`.
/// The bounds of the answer when no speed does.
pub fn fit(gaps: &[f64], longest_wait: f64, target: f64) -> f64 {
    let length =
        |speed: f64| -> f64 { gaps.iter().map(|gap| (gap * speed).min(longest_wait)).sum() };
    let (mut lo, mut hi) = (FASTEST, SLOWEST);
    for _ in 0..40 {
        let mid = (lo * hi).sqrt();
        if length(mid) < target {
            lo = mid;
        } else {
            hi = mid;
        }
    }
    three_digits(hi)
}

/// A commit of a run, and when it plays.
#[derive(Copy, Clone, Debug, PartialEq)]
pub struct Play {
    /// Its index in the log.
    pub commit: u32,
    /// Its time, in unix seconds.
    pub time: i64,
    /// Seconds into the run, at `time-scale` 1.
    pub at: f64,
}

/// When the commits of a run play: the dates between two of them pass at the
/// run's speed, and no longer than auto-skip lets them. An estimate, as what
/// auto-skip waits for depends on how long people are busy.
#[derive(Clone, Debug, Default)]
pub struct Timeline {
    plays: Vec<Play>,
    seconds_per_day: f64,
}

impl Timeline {
    /// `commits` are (index, time) of those that play, in that order.
    pub fn new(commits: Vec<(usize, i64)>, seconds_per_day: f64, auto_skip: f64) -> Self {
        let longest_wait = longest_wait(auto_skip);
        let mut plays: Vec<Play> = Vec::with_capacity(commits.len());
        for (commit, time) in commits {
            let at = plays.last().map_or(0.0, |last| {
                // A commit dated before the one ahead of it plays at once.
                let gap = time.saturating_sub(last.time).max(0) as f64 / DAY;
                last.at + (gap * seconds_per_day).min(longest_wait)
            });
            plays.push(Play {
                commit: commit as u32,
                time,
                at,
            });
        }
        Timeline {
            plays,
            seconds_per_day,
        }
    }

    pub fn plays(&self) -> &[Play] {
        &self.plays
    }

    /// When the last commit plays.
    pub fn length(&self) -> f64 {
        self.plays.last().map_or(0.0, |last| last.at)
    }

    /// The play at or after `seconds`, or the last.
    pub fn find(&self, seconds: f64) -> usize {
        self.plays
            .partition_point(|play| play.at < seconds)
            .min(self.plays.len().saturating_sub(1))
    }

    /// The date `seconds` into the run, just before play `next`.
    pub fn clock(&self, next: usize, seconds: f64) -> i64 {
        let play = self.plays[next];
        let Some(last) = next.checked_sub(1).map(|i| self.plays[i]) else {
            return play.time;
        };
        let passed = (seconds - last.at).max(0.0) / self.seconds_per_day * DAY;
        last.time
            .saturating_add(passed as i64)
            .min(play.time.max(last.time))
    }

    /// Seconds into the run when the log's commit `next` is the next to play,
    /// the date is `clock`, and that of the last commit was `last`.
    pub fn position(&self, next: usize, clock: i64, last: i64) -> f64 {
        let i = self
            .plays
            .partition_point(|play| (play.commit as usize) < next);
        if i == 0 || i == self.plays.len() {
            return if i == 0 { 0.0 } else { self.length() };
        }
        let passed = clock.saturating_sub(last).max(0) as f64 / DAY * self.seconds_per_day;
        (self.plays[i - 1].at + passed).min(self.plays[i].at)
    }
}

/// The longest wait between two commits, in seconds.
fn longest_wait(auto_skip: f64) -> f64 {
    if auto_skip >= 0.0 {
        auto_skip + BUSY
    } else {
        f64::INFINITY
    }
}

/// `value` to three significant digits: it is shown, and it is an option's value.
fn three_digits(value: f64) -> f64 {
    format!("{value:.2e}").parse().unwrap_or(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    const D: i64 = 86_400;

    fn every(gap: i64, count: i64) -> Vec<i64> {
        (0..count).map(|i| 1_600_000_000 + i * gap).collect()
    }

    /// Length of the run in seconds, with Gource's 3 s auto-skip.
    fn length(times: &[i64], speed: f64) -> f64 {
        times
            .windows(2)
            .map(|w| ((w[1] - w[0]) as f64 / DAY * speed).clamp(0.0, 4.5))
            .sum()
    }

    #[test]
    fn the_target_grows_with_the_commits_between_20_s_and_2_min() {
        assert_eq!(target_seconds(0), 20.0);
        assert_eq!(target_seconds(10), 20.0);
        assert_eq!(target_seconds(1000), 60.0);
        assert_eq!(target_seconds(150_000).round(), 104.0);
        assert_eq!(target_seconds(10_000_000), 120.0);
    }

    #[test]
    fn a_run_takes_its_target_whatever_the_span() {
        // two days, a year, twenty years
        for times in [every(1200, 144), every(D, 365), every(D / 2, 14_600)] {
            let speed = seconds_per_day(&times, 3.0).unwrap();
            let target = target_seconds(times.len());
            let ratio = length(&times, speed) / target;
            assert!((0.98..1.02).contains(&ratio), "{speed}: {ratio}");
        }
    }

    #[test]
    fn a_long_silence_does_not_hurry_the_busy_times() {
        let mut times = every(D / 8, 150);
        let after = times.last().unwrap() + 1800 * D;
        times.extend((0..150).map(|i| after + i * D / 8));
        let speed = seconds_per_day(&times, 3.0).unwrap();
        assert!((length(&times, speed) / target_seconds(300) - 1.0).abs() < 0.02);
        // Spread over the whole span it would be a fortieth of that.
        assert!(speed > 0.5, "{speed}");
        // Without auto-skip the silence does play out.
        assert!(seconds_per_day(&times, -1.0).unwrap() < 0.05);
    }

    #[test]
    fn few_commits_do_not_ask_for_more_than_their_gaps_can_fill() {
        let speed = seconds_per_day(&[0, 365 * D], 3.0).unwrap();
        assert!((365.0 * speed - 3.6).abs() < 0.05, "{speed}");
    }

    #[test]
    fn a_run_fits_the_length_asked_for() {
        let gaps = [1.0, 0.5, 400.0, 2.0];
        // the long gap is waited for 8 s, the others share the rest
        assert_eq!(fit(&gaps, 8.0, 15.0), 2.0);
        assert_eq!(fit(&gaps, f64::INFINITY, 40.35), 0.1);
        assert_eq!(fit(&gaps, 8.0, -1.0), FASTEST);
        assert_eq!(fit(&gaps, 8.0, 99.0), SLOWEST);
        assert_eq!(fit(&[], 8.0, 10.0), SLOWEST);
    }

    #[test]
    fn commits_at_one_time_or_back_in_time_have_no_speed() {
        assert_eq!(seconds_per_day(&[], 3.0), None);
        assert_eq!(seconds_per_day(&[5], 3.0), None);
        assert_eq!(seconds_per_day(&[5, 5, 5], 3.0), None);
        assert_eq!(seconds_per_day(&[5, 4, 3], 3.0), None);
        assert!(seconds_per_day(&[i64::MIN, i64::MAX], 3.0).unwrap() > 0.0);
    }

    #[test]
    fn a_timeline_maps_commits_dates_and_seconds() {
        // a day, two quiet years, half a day back in time, a day
        let times = [0, D, 731 * D, 730 * D + D / 2, 732 * D];
        let commits = times.iter().enumerate().map(|(i, &t)| (i * 2, t)).collect();
        let line = Timeline::new(commits, 2.0, 3.0);
        let at: Vec<f64> = line.plays().iter().map(|p| p.at).collect();
        assert_eq!(at, [0.0, 2.0, 6.5, 6.5, 9.5]);
        assert_eq!(line.length(), 9.5);

        assert_eq!(line.find(0.0), 0);
        assert_eq!(line.find(1.0), 1);
        assert_eq!(line.find(6.5), 2);
        assert_eq!(line.find(99.0), 4);
        assert_eq!(line.clock(0, 0.0), 0);
        assert_eq!(line.clock(1, 1.0), D / 2);
        assert_eq!(line.clock(2, 2.0), D);
        // back in time: not before the last, not past the next
        assert_eq!(line.clock(3, 6.5), 731 * D);

        assert_eq!(line.position(0, 0, 0), 0.0);
        assert_eq!(line.position(1, D / 2, 0), 1.0, "commit 1 does not play");
        assert_eq!(line.position(2, 5 * D, 0), 2.0, "the next commit is due");
        assert_eq!(line.position(4, 2 * D, D), 4.0);
        assert_eq!(line.position(4, 600 * D, D), 6.5, "auto-skip is due");
        assert_eq!(line.position(99, 732 * D, 732 * D), 9.5);

        let empty = Timeline::new(Vec::new(), 2.0, 3.0);
        assert_eq!((empty.length(), empty.position(0, 5, 5)), (0.0, 0.0));
    }

    #[test]
    fn the_answer_has_three_digits() {
        assert_eq!(three_digits(0.336_127), 0.336);
        assert_eq!(three_digits(20.9925), 21.0);
        assert_eq!(three_digits(0.009_87), 0.009_87);
    }
}
