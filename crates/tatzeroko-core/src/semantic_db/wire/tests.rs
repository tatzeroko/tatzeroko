use serde::Deserialize;

use super::{KINDS, Place, Related, SymbolKey, read_question};

/// The derived reader that `read_question` replaced, kept as the reference
/// for what every question JSON decodes to or is refused with.
#[allow(dead_code, reason = "its fields are compared through Debug")]
#[derive(Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Question {
    NamesAt {
        file: String,
        offset: u32,
    },
    Occurrences {
        file: String,
        name: String,
        is_type: bool,
        #[serde(default)]
        is_call: bool,
        #[serde(default)]
        from: u32,
        #[serde(default)]
        limit: Option<u32>,
    },
    LabelUses {
        file: String,
    },
    FilesMentioning {
        name: String,
        #[serde(default)]
        after: Option<String>,
        #[serde(default)]
        limit: Option<u32>,
    },
    Relations {
        members: Vec<Place>,
    },
    TypesNamed {
        reference: String,
        from_file: String,
    },
    MethodsNamed {
        owner: String,
        name: String,
        from_file: String,
    },
    CompletionAt {
        file: String,
        offset: u32,
    },
    SignatureHelpAt {
        file: String,
        offset: u32,
    },
    ImportableMethods {
        project_root: String,
    },
    ResolveDeclarationTypes {
        from_file: String,
        reference: String,
    },
    DocumentSymbols {},
    WorkspaceSymbols {
        query: String,
        limit: u32,
    },
    WorkspaceSymbol {
        key: SymbolKey,
    },
    ItemsAt {
        file: String,
        offset: u32,
    },
    ItemOf {
        key: SymbolKey,
    },
    CallsFrom {
        key: SymbolKey,
    },
    IncomingCallsIn {
        file: String,
        callee: SymbolKey,
        family: Vec<Related>,
        platform_types: Vec<String>,
        #[serde(default)]
        from: u32,
        #[serde(default)]
        limit: Option<u32>,
    },
    Supertypes {
        key: SymbolKey,
    },
    Subtypes {
        key: SymbolKey,
    },
    ImplementationsAt {
        file: String,
        offset: u32,
    },
    HoldsText {
        file: String,
    },
    Memory,
}

const KEY: &str = r#"{"file":"/p/A.cls","path":["a"],"member":{"kind":"method","name":"run","ordinal":0,"parameters":["String"]}}"#;

/// Each kind as the TypeScript host sends it, with and without its optional
/// fields.
fn questions() -> Vec<String> {
    let at = |kind: &str| format!(r#"{{"kind":"{kind}","file":"/p/A.cls","offset":12}}"#);
    let keyed = |kind: &str| format!(r#"{{"kind":"{kind}","key":{KEY}}}"#);
    let mut all: Vec<String> = [
        "namesAt",
        "completionAt",
        "signatureHelpAt",
        "itemsAt",
        "implementationsAt",
    ]
    .into_iter()
    .map(at)
    .chain(
        [
            "workspaceSymbol",
            "itemOf",
            "callsFrom",
            "supertypes",
            "subtypes",
        ]
        .into_iter()
        .map(keyed),
    )
    .collect();
    all.extend(
        [
            r#"{"kind":"occurrences","file":"/p/A.cls","name":"run","isType":false}"#,
            r#"{"kind":"occurrences","file":"/p/A.cls","name":"run","isType":true,"from":3,"limit":10}"#,
            r#"{"kind":"labelUses","file":"/p/A.cls"}"#,
            r#"{"kind":"filesMentioning","name":"run"}"#,
            r#"{"kind":"filesMentioning","name":"run","after":"/p/A.cls","limit":5}"#,
            r#"{"kind":"filesMentioning","name":"run","after":null,"limit":null}"#,
            r#"{"kind":"relations","members":[{"file":"/p/A.cls","offset":4}]}"#,
            r#"{"kind":"relations","members":[]}"#,
            r#"{"kind":"typesNamed","reference":"A.B","fromFile":"/p/A.cls"}"#,
            r#"{"kind":"methodsNamed","owner":"a","name":"run","fromFile":"/p/A.cls"}"#,
            r#"{"kind":"importableMethods","projectRoot":"/p"}"#,
            r#"{"kind":"resolveDeclarationTypes","reference":"A","fromFile":"/p/A.cls"}"#,
            r#"{"kind":"documentSymbols","file":"/p/A.cls"}"#,
            r#"{"kind":"documentSymbols"}"#,
            r#"{"kind":"workspaceSymbols","query":"ru","limit":100}"#,
            r#"{"kind":"holdsText","file":"/p/A.cls"}"#,
            r#"{"kind":"memory"}"#,
            r#"{"kind":"memory","file":"/p/A.cls"}"#,
            r#"{"file":"/p/A.cls","offset":12,"kind":"namesAt"}"#,
            r#"{"kind":"namesAt","file":"/p/A.cls","offset":12,"unknown":[1,{"x":2}]}"#,
            r#"{"kind":"name\u0073At","file":"/p/A.cls","offset":12}"#,
            r#" { "kind" : "memory" } "#,
        ]
        .map(str::to_owned),
    );
    all.push(format!(
        r#"{{"kind":"incomingCallsIn","file":"/p/A.cls","callee":{KEY},"family":[{{"file":"/p/B.cls","offset":3,"relation":"mayDispatch"}}],"platformTypes":["schedulable"]}}"#
    ));
    all.push(format!(
        r#"{{"kind":"incomingCallsIn","file":"/p/A.cls","callee":{KEY},"family":[],"platformTypes":[],"from":40,"limit":20}}"#
    ));
    all
}

/// Questions no host sends, each refused somewhere else.
const MALFORMED: &[&str] = &[
    r#"{"kind":"missing"}"#,
    r#"{"kind":"NamesAt","file":"/p/A.cls","offset":12}"#,
    r#"{"kind":7}"#,
    r#"{"kind":null}"#,
    r#"{"file":"/p/A.cls","offset":12}"#,
    "{}",
    r#"{"kind":"namesAt","file":"/p/A.cls"}"#,
    r#"{"kind":"namesAt","offset":12}"#,
    r#"{"kind":"namesAt","file":"/p/A.cls","offset":"12"}"#,
    r#"{"kind":"namesAt","file":"/p/A.cls","offset":-1}"#,
    r#"{"kind":"namesAt","file":"/p/A.cls","offset":4294967296}"#,
    r#"{"kind":"namesAt","file":"/p/A.cls","offset":1.5}"#,
    r#"{"kind":"namesAt","file":7,"offset":12}"#,
    r#"{"kind":"namesAt","file":null,"offset":12}"#,
    r#"{"kind":"namesAt","file":"/p/A.cls","file":"/p/B.cls","offset":12}"#,
    r#"{"kind":"namesAt","kind":"memory","file":"/p/A.cls","offset":12}"#,
    r#"{"kind":"occurrences","file":"/p/A.cls","name":"run"}"#,
    r#"{"kind":"occurrences","file":"/p/A.cls","name":"run","isType":"yes"}"#,
    r#"{"kind":"occurrences","file":"/p/A.cls","name":"run","isType":true,"from":null}"#,
    r#"{"kind":"filesMentioning","name":"run","limit":"5"}"#,
    r#"{"kind":"relations","members":[{"file":"/p/A.cls"}]}"#,
    r#"{"kind":"relations","members":{}}"#,
    r#"{"kind":"typesNamed","reference":"A","from_file":"/p/A.cls"}"#,
    r#"{"kind":"workspaceSymbols","query":"ru"}"#,
    r#"{"kind":"workspaceSymbol","key":{"file":"/p/A.cls"}}"#,
    r#"{"kind":"itemOf","key":{"file":"/p/A.cls","path":["a"],"member":{"kind":"field","name":"x","ordinal":0}}}"#,
    r#"{"kind":"incomingCallsIn","file":"/p/A.cls","callee":{"file":"/p/A.cls","path":[]},"family":[{"file":"/p/B.cls","offset":3,"relation":"other"}],"platformTypes":[]}"#,
    r#"{"kind":"memory","extra":"#,
    r#"{"kind":"memory"} trailing"#,
    r#"{"kind":"memory""#,
    "",
    "null",
    "7",
    r#""namesAt""#,
];

fn derived(json: &str) -> Result<String, String> {
    serde_json::from_str::<Question>(json)
        .map(|question| format!("{question:?}"))
        .map_err(|error| error.to_string())
}

fn read(json: &str) -> Result<String, String> {
    read_question(json)
        .map(|question| format!("{question:?}"))
        .map_err(|error| error.to_string())
}

#[test]
fn every_question_a_host_sends_reads_as_the_derived_reader_read_it() {
    let questions = questions();
    for kind in KINDS {
        let field = format!(r#""kind":"{kind}""#);
        assert!(questions.iter().any(|json| json.contains(&field)), "{kind}");
    }
    for json in questions {
        let expected = derived(&json);
        assert!(expected.is_ok(), "{json}: {expected:?}");
        assert_eq!(read(&json), expected, "{json}");
    }
}

#[test]
fn a_malformed_question_is_refused_as_the_derived_reader_refused_it() {
    for json in MALFORMED {
        assert_eq!(read(json), derived(json), "{json}");
    }
}

/// The derive also read a question written as an array, its kind first and
/// then the fields in order; no host writes one, and it is refused now.
#[test]
fn a_question_written_as_an_array_is_refused() {
    for json in ["[]", r#"["memory"]"#, r#"["namesAt","/p/A.cls",12]"#] {
        let refusal = read(json).expect_err(json);
        assert!(
            refusal.starts_with("invalid type: sequence, expected internally tagged enum Question"),
            "{json}: {refusal}"
        );
    }
}
