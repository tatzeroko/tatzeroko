use super::TypeRef;

/// Conservative return types for platform calls whose public Apex signatures
/// are stable enough to use without a workspace declaration.
#[allow(clippy::match_same_arms, clippy::too_many_lines)] // Keep the evidence-backed signature catalog readable by receiver.
pub(super) fn call_type(receiver: &str, name: &str, argument_count: usize) -> Option<TypeRef> {
    let normalized_receiver = receiver.trim().to_ascii_lowercase();
    let receiver = normalized_receiver
        .strip_prefix("system.")
        .or_else(|| normalized_receiver.strip_prefix("schema."))
        .unwrap_or(&normalized_receiver)
        .to_owned();
    let name = name.to_ascii_lowercase();
    let written = match (receiver.as_str(), name.as_str(), argument_count) {
        ("system", "now", 0) => "Datetime",
        ("system", "today", 0) => "Date",
        ("system", "currenttimemillis", 0) => "Long",
        (
            "system",
            "isbatch" | "isfuture" | "isqueuable" | "isscheduled" | "istest" | "isrunningtest"
            | "issandbox",
            0,
        ) => "Boolean",
        (
            "system",
            "getcputime"
            | "getlimitqueries"
            | "getlimitquerylocatorrows"
            | "getlimitdmlstatements"
            | "getlimitdmlrows"
            | "getlimitcallouts"
            | "getlimitfuturecalls"
            | "getlimitqueuablejobs"
            | "getlimitheapheadroom"
            | "getlimitlongrunningscript",
            0,
        ) => "Integer",
        ("system", "getrequestid" | "gettransactionid", 0) => "String",
        ("math", "random", 0) => "Double",
        ("json", "serialize" | "serializepretty", 1) => "String",
        ("json", "deserializeuntyped", 1) => "Object",
        ("encodingutil", "base64encode" | "urlencode", 1..=2) => "String",
        ("encodingutil", "base64decode", 1) => "Blob",
        ("id", "valueof", 1) => "Id",
        ("id", "to15", 0) => "String",
        ("integer", "valueof", 1) => "Integer",
        ("integer", "format", 0) => "String",
        ("long", "valueof", 1) => "Long",
        ("long", "intvalue", 0) => "Integer",
        ("long", "format", 0) => "String",
        ("double", "valueof", 1) => "Double",
        ("double", "intvalue", 0) => "Integer",
        ("double", "format", 0) => "String",
        ("decimal", "valueof", 1) => "Decimal",
        ("decimal", "scale" | "precision", 0) => "Integer",
        ("date", "today", 0) => "Date",
        ("date", "newinstance" | "valueof" | "parse", 1..=3) => "Date",
        ("datetime", "now", 0) => "Datetime",
        (
            "datetime",
            "newinstance" | "newinstancegmt" | "valueof" | "valueofgmt" | "parse",
            1..=7,
        ) => "Datetime",
        ("time", "newinstance", 1..=4) => "Time",
        ("blob", "valueof", 1) => "Blob",
        ("string", "valueof" | "valueofgmt", 1..=2) => "String",
        ("string", "length", 0) => "Integer",
        (
            "string",
            "contains"
            | "containsany"
            | "containsignorecase"
            | "containsnone"
            | "containsonly"
            | "endswith"
            | "endswithignorecase"
            | "equals"
            | "equalsignorecase"
            | "isalllowercase"
            | "isalluppercase"
            | "isalpha"
            | "isalphanumeric"
            | "isblank"
            | "isempty"
            | "isnotblank"
            | "isnotempty"
            | "isnumeric"
            | "iswhitespace"
            | "startswith"
            | "startswithignorecase",
            0..=2,
        ) => "Boolean",
        (
            "string",
            "tolowercase"
            | "touppercase"
            | "trim"
            | "replace"
            | "replaceall"
            | "replacefirst"
            | "substring"
            | "substringafter"
            | "substringafterlast"
            | "substringbefore"
            | "substringbeforelast"
            | "substringbetween"
            | "left"
            | "right"
            | "format"
            | "capitalize"
            | "uncapitalize",
            0..=3,
        ) => "String",
        (
            "string",
            "abbreviate" | "center" | "deletewhitespace" | "difference" | "escapecsv"
            | "escapehtml4" | "escapejava" | "escapesinglequotes" | "escapexml" | "join"
            | "leftpad" | "mid" | "normalizespace" | "remove" | "removeend" | "removestart"
            | "repeat" | "reverse" | "rightpad" | "striphtmltags" | "swapcase" | "unescapehtml4",
            0..=3,
        ) => "String",
        (
            "string",
            "charat"
            | "codepointat"
            | "compareto"
            | "countmatches"
            | "getlevenshteindistance"
            | "hashcode"
            | "indexof"
            | "indexofignorecase"
            | "lastindexof",
            0..=3,
        ) => "Integer",
        ("string", "split" | "splitbycharactertype", 0..=2) => "List<String>",
        ("date", "adddays" | "addmonths" | "addyears" | "tostartofmonth" | "tostartofweek", 1) => {
            "Date"
        }
        (
            "date",
            "day" | "month" | "year" | "dayofyear" | "daysinmonth" | "daysbetween"
            | "monthsbetween",
            0..=1,
        ) => "Integer",
        ("date", "isleapyear" | "issameday", 0..=1) => "Boolean",
        ("date", "format", 0..=1) => "String",
        (
            "datetime",
            "adddays" | "addhours" | "addminutes" | "addmonths" | "addseconds" | "addyears",
            1,
        ) => "Datetime",
        ("datetime", "date" | "dategmt", 0) => "Date",
        ("datetime", "time" | "timegmt", 0) => "Time",
        ("datetime", "gettime", 0) => "Long",
        (
            "datetime",
            "day" | "daygmt" | "hour" | "hourgmt" | "minute" | "minutegmt" | "month" | "monthgmt"
            | "second" | "millisecond" | "year" | "yeargmt",
            0,
        ) => "Integer",
        ("datetime", "format" | "formatgmt" | "formatlong", 0..=1) => "String",
        ("datetime", "issameday", 1) => "Boolean",
        ("decimal", "intvalue", 0) => "Integer",
        ("decimal", "doublevalue", 0) => "Double",
        ("decimal", "longvalue", 0) => "Long",
        ("decimal", "format" | "toplainstring", 0) => "String",
        ("decimal", "setscale" | "striptrailingzeros" | "divide", 1..=2) => "Decimal",
        ("blob", "size", 0) => "Integer",
        ("blob", "tostring" | "topdf", 0) => "String",
        ("sobjectfield", "getdescribe", 0) => "Schema.DescribeFieldResult",
        _ => return None,
    };
    Some(TypeRef {
        written: written.to_owned(),
    })
}

#[cfg(test)]
mod tests {
    use super::call_type;

    #[test]
    fn resolves_curated_platform_returns_case_insensitively() {
        assert_eq!(
            call_type("System", "getCpuTime", 0).map(|value| value.written),
            Some("Integer".to_owned())
        );
        assert_eq!(
            call_type("Schema.SObjectField", "getDescribe", 0).map(|value| value.written),
            Some("Schema.DescribeFieldResult".to_owned())
        );
        assert_eq!(
            call_type("String", "startsWith", 1).map(|value| value.written),
            Some("Boolean".to_owned())
        );
        assert_eq!(
            call_type("DateTime", "date", 0).map(|value| value.written),
            Some("Date".to_owned())
        );
    }

    #[test]
    fn rejects_curated_platform_calls_with_wrong_arity() {
        assert_eq!(call_type("String", "length", 1), None);
        assert_eq!(call_type("Integer", "format", 1), None);
        assert_eq!(call_type("DateTime", "hour", 1), None);
    }
}
