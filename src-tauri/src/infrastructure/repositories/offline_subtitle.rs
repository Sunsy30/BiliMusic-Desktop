use crate::infrastructure::providers::bilibili::{
    SubtitleChoice, SubtitleLine, subtitle_language_key,
};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;

pub(crate) type SubtitleSources = HashSet<(String, i64)>;

pub(crate) fn preferred_choice<'a>(
    choices: &'a [SubtitleChoice],
    preference: Option<&str>,
) -> Option<&'a SubtitleChoice> {
    let preferred_key = preference.map(subtitle_language_key);
    choices.iter().min_by_key(|choice| {
        if preference == Some(choice.language.as_str()) {
            0
        } else if preferred_key
            .as_ref()
            .is_some_and(|key| *key == choice.language_key)
        {
            if !choice.ai { 1 } else { 2 }
        } else {
            match (choice.language_key.as_str(), choice.ai) {
                ("zh", false) => 3,
                ("zh", true) => 4,
                (_, false) => 5,
                (_, true) => 6,
            }
        }
    })
}

pub(crate) struct OfflineSubtitleRepository;

impl OfflineSubtitleRepository {
    pub fn save_choices(
        c: &Connection,
        bvid: &str,
        cid: i64,
        choices: &[SubtitleChoice],
    ) -> rusqlite::Result<()> {
        let tx = c.unchecked_transaction()?;
        for choice in choices {
            Self::upsert(&tx, bvid, cid, choice, None)?;
        }
        tx.commit()
    }

    pub fn save_lines(
        c: &Connection,
        bvid: &str,
        cid: i64,
        choice: &SubtitleChoice,
        lines: &[SubtitleLine],
    ) -> rusqlite::Result<()> {
        if lines.is_empty() {
            return Ok(());
        }
        let json = serde_json::to_string(lines)
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
        Self::upsert(c, bvid, cid, choice, Some(&json))
    }

    fn upsert(
        c: &Connection,
        bvid: &str,
        cid: i64,
        choice: &SubtitleChoice,
        json: Option<&str>,
    ) -> rusqlite::Result<()> {
        c.execute(
            "INSERT INTO offline_subtitles(bvid,cid,language,language_key,label,ai,lines_json)
             VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(bvid,cid,language) DO UPDATE SET language_key=excluded.language_key,
                 label=excluded.label,ai=excluded.ai,updated_at=excluded.updated_at,
                 lines_json=COALESCE(excluded.lines_json,offline_subtitles.lines_json)",
            params![
                bvid,
                cid,
                choice.language,
                choice.language_key,
                choice.label,
                choice.ai,
                json
            ],
        )?;
        Ok(())
    }

    // Only expose tracks whose cues are available without the network.
    pub fn choices(c: &Connection, bvid: &str, cid: i64) -> rusqlite::Result<Vec<SubtitleChoice>> {
        c.prepare_cached(
            "SELECT language,language_key,label,ai FROM offline_subtitles
             WHERE bvid=?1 AND cid=?2 AND lines_json IS NOT NULL ORDER BY language",
        )?
        .query_map(params![bvid, cid], |row| {
            Ok(SubtitleChoice {
                language: row.get(0)?,
                language_key: row.get(1)?,
                label: row.get(2)?,
                ai: row.get(3)?,
            })
        })?
        .collect()
    }

    pub fn lines(
        c: &Connection,
        bvid: &str,
        cid: i64,
        language: &str,
    ) -> rusqlite::Result<Vec<SubtitleLine>> {
        let raw: Option<String> = c
            .query_row(
                "SELECT lines_json FROM offline_subtitles
                 WHERE bvid=?1 AND cid=?2 AND language=?3 AND lines_json IS NOT NULL",
                params![bvid, cid, language],
                |row| row.get(0),
            )
            .optional()?;
        Ok(raw
            .and_then(|json| serde_json::from_str(&json).ok())
            .unwrap_or_default())
    }

    #[cfg(any(
        test,
        target_os = "macos",
        target_os = "android",
        target_os = "ios",
        target_env = "ohos"
    ))]
    pub fn preferred_lines(
        c: &Connection,
        bvid: &str,
        cid: i64,
        preference: Option<&str>,
    ) -> rusqlite::Result<Vec<SubtitleLine>> {
        let choices = Self::choices(c, bvid, cid)?;
        match preferred_choice(&choices, preference) {
            Some(choice) => Self::lines(c, bvid, cid, &choice.language),
            None => Ok(vec![]),
        }
    }

    pub fn prune(c: &Connection, live: &SubtitleSources) -> rusqlite::Result<()> {
        let tx = c.unchecked_transaction()?;
        let sources: SubtitleSources = tx
            .prepare("SELECT DISTINCT bvid,cid FROM offline_subtitles")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<Result<_, _>>()?;
        {
            let mut delete =
                tx.prepare("DELETE FROM offline_subtitles WHERE bvid=?1 AND cid=?2")?;
            for (bvid, cid) in sources.difference(live) {
                delete.execute(params![bvid, cid])?;
            }
        }
        tx.commit()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_tracks_win_within_each_fallback_and_exact_ai_preferences_still_win() {
        let choice = |language: &str, ai| SubtitleChoice {
            language: language.into(),
            language_key: subtitle_language_key(language),
            label: language.into(),
            ai,
        };
        let ai_en = choice("ai-en", true);
        let en = choice("en-US", false);
        let ai_zh = choice("ai-zh", true);
        let zh = choice("zh-Hans", false);
        let choices = [ai_en.clone(), en.clone(), ai_zh.clone(), zh.clone()];
        assert_eq!(preferred_choice(&choices, None), Some(&zh));
        assert_eq!(preferred_choice(&choices, Some("ai-cmn")), Some(&zh));
        assert_eq!(preferred_choice(&choices, Some("en-GB")), Some(&en));
        assert_eq!(preferred_choice(&choices, Some("ai-zh")), Some(&ai_zh));
        assert_eq!(preferred_choice(&choices[..2], None), Some(&en));
        assert_eq!(preferred_choice(&choices[..1], None), Some(&ai_en));
        assert_eq!(preferred_choice(&choices[..3], None), Some(&ai_zh));
    }
}
