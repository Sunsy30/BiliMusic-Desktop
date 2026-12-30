//! Same snapshot pull protocol as the mobile drivers. Row identity and order
//! remain in Queue. A notification never serializes the expanded groups.
use super::*;
impl Service {
    pub(super) fn expand(&mut self, plan: &Value) {
        let Some(parts) = plan["parts"].as_array() else {
            return;
        };
        let Some(id) = plan["entryId"].as_str() else {
            return;
        };
        let Some(at) = self
            .queue
            .rows
            .iter()
            .position(|r| r["resolveParts"] == true && queue::key(r) == id)
        else {
            return;
        };
        self.queue.rows.splice(at..=at, parts.iter().cloned());
        self.expansions.insert(id.to_owned(), parts.clone());
        self.structure += 1;
    }
    pub(super) fn expansion_page(&self, mut offset: usize) -> Value {
        let mut answer = json!({"engineInstanceId":self.engine,"expansionVersion":self.structure,"expansionOffset":offset,"expandedEntries":{}});
        let mut room = 512;
        for (id, parts) in &self.expansions {
            let count = parts.len().max(1);
            if offset >= count {
                offset -= count;
                continue;
            }
            let end = (offset + room).min(parts.len());
            answer["expandedEntries"][id] = json!(&parts[offset..end]);
            room -= (end - offset).max(1);
            if room == 0 {
                break;
            }
            offset = 0;
        }
        answer
    }
}
#[test]
fn full_page_then_removal_and_no_delta_are_distinct() {
    let mut s = Service::default();
    s.queue.rows = vec![
        json!({"id":"a","resolveParts":true}),
        json!({"id":"b","resolveParts":true}),
    ];
    s.expand(&json!({"entryId":"a","parts":(0..512).map(|i|json!({"id":i})).collect::<Vec<_>>()}));
    s.expand(&json!({"entryId":"b","parts":[]}));
    let first = s.expansion_page(0);
    assert_eq!(first["expandedEntries"]["a"].as_array().unwrap().len(), 512);
    assert!(first["expandedEntries"].get("b").is_none());
    assert_eq!(s.expansion_page(512)["expandedEntries"]["b"], json!([]));
    assert_eq!(s.queue.rows.len(), 512);
}
