//! Return types of common platform members, written from the public Apex
//! reference. A missing entry means "unknown", never a wrong type, so overloads
//! with different results are left out.

use std::collections::HashMap;
use std::sync::LazyLock;

use super::declarations::strip_namespace;

/// Receivers in lower case, without `System.` or `Schema.`, each with result
/// types and the space-separated members that have them. A leading `.` marks a
/// property.
const SIGNATURES: &[(&str, &[(&str, &str)])] = &[
    (
        "string",
        &[
            (
                "String",
                "abbreviate capitalize center deletewhitespace difference escapecsv escapehtml4 escapejava escapesinglequotes escapexml format join left leftpad mid normalizespace remove removeend removestart repeat replace replaceall replacefirst reverse right rightpad striphtmltags substring substringafter substringafterlast substringbefore substringbeforelast substringbetween swapcase tolowercase touppercase trim uncapitalize unescapehtml4 valueof valueofgmt",
            ),
            (
                "Boolean",
                "contains containsany containsignorecase containsnone containsonly endswith endswithignorecase equals equalsignorecase isalllowercase isalluppercase isalpha isalphanumeric isblank isempty isnotblank isnotempty isnumeric iswhitespace startswith startswithignorecase",
            ),
            (
                "Integer",
                "charat codepointat compareto countmatches getlevenshteindistance hashcode indexof indexofignorecase lastindexof length",
            ),
            ("List<String>", "split splitbycharactertype"),
        ],
    ),
    (
        "id",
        &[
            ("Id", "valueof"),
            ("Schema.SObjectType", "getsobjecttype"),
            ("String", "to15"),
        ],
    ),
    ("integer", &[("Integer", "valueof"), ("String", "format")]),
    (
        "long",
        &[
            ("Long", "valueof"),
            ("Integer", "intvalue"),
            ("String", "format"),
        ],
    ),
    (
        "double",
        &[
            ("Double", "valueof"),
            ("Integer", "intvalue"),
            ("String", "format"),
        ],
    ),
    (
        "decimal",
        &[
            ("Decimal", "valueof setscale striptrailingzeros divide"),
            ("Integer", "intvalue scale precision"),
            ("Double", "doublevalue"),
            ("Long", "longvalue"),
            ("String", "format toplainstring"),
        ],
    ),
    (
        "date",
        &[
            (
                "Date",
                "today newinstance adddays addmonths addyears tostartofmonth tostartofweek valueof parse",
            ),
            (
                "Integer",
                "day month year daysbetween daysinmonth dayofyear monthsbetween",
            ),
            ("Boolean", "isleapyear issameday"),
            ("String", "format"),
        ],
    ),
    (
        "datetime",
        &[
            (
                "Datetime",
                "now newinstance newinstancegmt adddays addhours addminutes addmonths addseconds addyears valueof valueofgmt parse",
            ),
            ("Date", "date dategmt"),
            ("Time", "time timegmt"),
            ("Long", "gettime"),
            (
                "Integer",
                "day daygmt hour hourgmt minute minutegmt month monthgmt second millisecond year yeargmt",
            ),
            ("String", "format formatgmt formatlong"),
            ("Boolean", "issameday"),
        ],
    ),
    (
        "time",
        &[
            (
                "Time",
                "newinstance addhours addminutes addseconds addmilliseconds",
            ),
            ("Integer", "hour minute second millisecond"),
        ],
    ),
    (
        "blob",
        &[
            ("Blob", "valueof topdf"),
            ("Integer", "size"),
            ("String", "tostring"),
        ],
    ),
    (
        "system",
        &[
            ("Datetime", "now"),
            ("Date", "today"),
            ("Boolean", "isbatch isfuture isqueueable isscheduled"),
            ("Long", "currenttimemillis"),
            ("String", "schedule"),
            ("Id", "enqueuejob"),
        ],
    ),
    ("math", &[("Double", "random")]),
    (
        "json",
        &[
            ("String", "serialize serializepretty"),
            ("Object", "deserializeuntyped"),
            ("JSONGenerator", "creategenerator"),
            ("JSONParser", "createparser"),
        ],
    ),
    (
        "type",
        &[
            ("System.Type", "forname"),
            ("String", "getname"),
            ("Object", "newinstance"),
        ],
    ),
    (
        "userinfo",
        &[
            (
                "String",
                "getdefaultcurrency getfirstname getlanguage getlastname getlocale getname getorganizationid getorganizationname getprofileid getsessionid getuitheme getuserid getusername getuseremail getuserroleid getusertype",
            ),
            ("System.TimeZone", "gettimezone"),
            ("Boolean", "ismulticurrencyorganization"),
        ],
    ),
    (
        "timezone",
        &[("String", "getid getdisplayname"), ("Integer", "getoffset")],
    ),
    (
        "uuid",
        &[
            ("System.UUID", "randomuuid fromstring"),
            ("String", "tostring"),
        ],
    ),
    (
        "url",
        &[
            ("System.URL", "getcurrentrequesturl getorgdomainurl"),
            (
                "String",
                "getauthority getfile gethost getpath getprotocol getquery getref toexternalform",
            ),
        ],
    ),
    (
        "pattern",
        &[
            ("System.Pattern", "compile"),
            ("System.Matcher", "matcher"),
            ("Boolean", "matches"),
            ("String", "pattern quote"),
            ("List<String>", "split"),
        ],
    ),
    (
        "matcher",
        &[
            ("Boolean", "find hitend lookingat matches requireend"),
            ("Integer", "end groupcount start"),
            ("String", "group replaceall replacefirst"),
        ],
    ),
    (
        "request",
        &[
            ("System.Request", "getcurrent"),
            ("String", "getrequestid"),
            ("Quiddity", "getquiddity"),
        ],
    ),
    (
        "test",
        &[
            ("Boolean", "isrunningtest"),
            ("Id", "getstandardpricebookid"),
        ],
    ),
    (
        "database",
        &[
            ("Database.QueryLocator", "getquerylocator"),
            ("Savepoint", "setsavepoint"),
            ("Integer", "countquery"),
            ("Id", "executebatch"),
        ],
    ),
    (
        "limits",
        &[(
            "Integer",
            "getaggregatequeries getcallouts getcputime getdmlrows getdmlstatements getfuturecalls getheapsize getlimitaggregatequeries getlimitcallouts getlimitcputime getlimitdmlrows getlimitdmlstatements getlimitfuturecalls getlimitheapsize getlimitqueries getlimitqueryrows getlimitqueueablejobs getlimitsoslqueries getqueries getqueryrows getqueueablejobs getsoslqueries",
        )],
    ),
    (
        "database.saveresult",
        &[
            ("List<Database.Error>", "geterrors"),
            ("Id", "getid"),
            ("Boolean", "issuccess"),
        ],
    ),
    (
        "database.deleteresult",
        &[
            ("List<Database.Error>", "geterrors"),
            ("Id", "getid"),
            ("Boolean", "issuccess"),
        ],
    ),
    (
        "database.undeleteresult",
        &[
            ("List<Database.Error>", "geterrors"),
            ("Id", "getid"),
            ("Boolean", "issuccess"),
        ],
    ),
    (
        "database.upsertresult",
        &[
            ("List<Database.Error>", "geterrors"),
            ("Id", "getid"),
            ("Boolean", "issuccess iscreated"),
        ],
    ),
    (
        "database.error",
        &[
            ("List<String>", "getfields"),
            ("String", "getmessage"),
            ("StatusCode", "getstatuscode"),
        ],
    ),
    ("http", &[("HttpResponse", "send")]),
    (
        "httprequest",
        &[
            ("String", "getbody getendpoint getheader getmethod"),
            ("Blob", "getbodyasblob"),
        ],
    ),
    (
        "httpresponse",
        &[
            ("String", "getbody getheader getstatus"),
            ("Integer", "getstatuscode"),
            ("Blob", "getbodyasblob"),
            ("List<String>", "getheaderkeys"),
        ],
    ),
    (
        "sobject",
        &[
            ("Schema.SObjectType", "getsobjecttype"),
            ("Map<String,Object>", "getpopulatedfieldsasmap"),
            ("Boolean", "isclone isset haserrors"),
            ("Id", "getclonesourceid"),
            ("List<Database.Error>", "geterrors"),
            ("SObject", "getsobject"),
            ("List<SObject>", "getsobjects"),
            ("Object", "get put"),
        ],
    ),
    (
        "sobjecttype",
        &[
            ("Schema.DescribeSObjectResult", "getdescribe"),
            ("SObject", "newsobject"),
        ],
    ),
    (
        "sobjectfield",
        &[
            ("Schema.DescribeFieldResult", "getdescribe"),
            ("String", "tostring"),
        ],
    ),
    (
        "describesobjectresult",
        &[
            ("Schema.SObjectTypeFields", ".fields"),
            ("Schema.SObjectTypeFieldSets", ".fieldsets"),
            (
                "String",
                "getkeyprefix getlabel getlabelplural getlocalname getname",
            ),
            (
                "Boolean",
                "isaccessible iscreateable iscustom iscustomsetting isdeletable isqueryable issearchable isundeletable isupdateable",
            ),
            ("Schema.SObjectType", "getsobjecttype"),
            ("List<Schema.ChildRelationship>", "getchildrelationships"),
            ("List<Schema.RecordTypeInfo>", "getrecordtypeinfos"),
            (
                "Map<String,Schema.RecordTypeInfo>",
                "getrecordtypeinfosbyname getrecordtypeinfosbydevelopername",
            ),
            ("Map<Id,Schema.RecordTypeInfo>", "getrecordtypeinfosbyid"),
        ],
    ),
    (
        "sobjecttypefields",
        &[("Map<String,Schema.SObjectField>", "getmap")],
    ),
    (
        "sobjecttypefieldsets",
        &[("Map<String,Schema.FieldSet>", "getmap")],
    ),
    (
        "describefieldresult",
        &[
            (
                "String",
                "getcalculatedformula getinlinehelptext getlabel getlocalname getname getrelationshipname",
            ),
            (
                "Integer",
                "getbytelength getdigits getlength getprecision getscale getrelationshiporder",
            ),
            (
                "Boolean",
                "isaccessible isautonumber iscalculated iscasesensitive iscreateable iscustom isexternalid isfilterable isgroupable ishtmlformatted isidlookup isnamefield isnamepointing isnillable issortable isunique isupdateable",
            ),
            ("Schema.SObjectField", "getsobjectfield getcontroller"),
            ("List<Schema.SObjectType>", "getreferenceto"),
            ("List<Schema.PicklistEntry>", "getpicklistvalues"),
            ("Schema.SObjectType", "getsobjecttype"),
            ("Schema.DisplayType", "gettype"),
            ("Schema.SOAPType", "getsoaptype"),
        ],
    ),
    (
        "childrelationship",
        &[
            ("Schema.SObjectType", "getchildsobject"),
            ("Schema.SObjectField", "getfield"),
            ("String", "getrelationshipname"),
            ("Boolean", "iscascadedelete"),
        ],
    ),
    (
        "recordtypeinfo",
        &[
            ("String", "getname getdevelopername"),
            ("Id", "getrecordtypeid"),
            (
                "Boolean",
                "isactive isavailable isdefaultrecordtypemapping ismaster",
            ),
        ],
    ),
    (
        "picklistentry",
        &[
            ("String", "getlabel getvalue"),
            ("Boolean", "isactive isdefaultvalue"),
        ],
    ),
    (
        "fieldset",
        &[
            ("List<Schema.FieldSetMember>", "getfields"),
            ("String", "getdescription getlabel getname getnamespace"),
            ("Schema.SObjectType", "getsobjecttype"),
        ],
    ),
    (
        "fieldsetmember",
        &[
            ("String", "getfieldpath getlabel"),
            ("Schema.DisplayType", "gettype"),
            ("Schema.SObjectField", "getsobjectfield"),
        ],
    ),
    (
        "schema",
        &[("Map<String,Schema.SObjectType>", "getglobaldescribe")],
    ),
    (
        "exception",
        &[
            ("String", "getmessage getstacktracestring gettypename"),
            ("Exception", "getcause"),
            ("Integer", "getlinenumber"),
        ],
    ),
];

type Members = HashMap<&'static str, &'static str>;

/// [`SIGNATURES`] by receiver, then by member.
static RETURN_TYPES: LazyLock<HashMap<&str, Members>> = LazyLock::new(|| {
    SIGNATURES
        .iter()
        .map(|&(receiver, groups)| {
            let members = groups
                .iter()
                .flat_map(|&(result, names)| {
                    names
                        .split(' ')
                        .map(move |name| (name.trim_start_matches('.'), result))
                })
                .collect();
            (receiver, members)
        })
        .collect()
});

/// Suffixes that only the names of SObjects carry.
const SOBJECT_SUFFIXES: &[&str] = &[
    "__c",
    "__e",
    "__mdt",
    "__b",
    "__x",
    "__share",
    "__history",
    "__feed",
    "__changeevent",
];

/// A type name as [`SIGNATURES`] spells receivers.
fn receiver_key(written: &str) -> String {
    strip_namespace(written, &["system.", "schema."]).to_ascii_lowercase()
}

/// Whether a name can be a platform class used for static calls.
pub(super) fn is_platform_class(name: &str) -> bool {
    RETURN_TYPES.contains_key(receiver_key(name).as_str())
}

/// Whether a type name has a suffix only SObjects carry. Standard objects such
/// as `Account` have none and are not recognised here.
pub(super) fn is_sobject_name(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    SOBJECT_SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
}

/// Type of a platform member, or `None` when not known for certain. A receiver
/// without the member falls back to what every SObject has when it is one, and
/// to `Exception`'s members when its name ends in `Exception`.
pub(super) fn platform_member(
    receiver: &str,
    name: &str,
    is_call: bool,
    is_sobject: bool,
) -> Option<&'static str> {
    let receiver = receiver_key(receiver);
    let name = name.to_ascii_lowercase();
    let is_property = matches!(name.as_str(), "fields" | "fieldsets");
    if is_call == is_property {
        return None;
    }
    let member_of = |receiver: &str| RETURN_TYPES.get(receiver)?.get(name.as_str()).copied();
    if let Some(declared) = member_of(&receiver) {
        return Some(declared);
    }
    if is_sobject || is_sobject_name(&receiver) {
        return member_of("sobject");
    }
    let is_exception = receiver.ends_with("exception")
        && receiver
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_');
    is_exception.then(|| member_of("exception")).flatten()
}

#[cfg(test)]
mod tests {
    use super::{is_platform_class, platform_member};

    #[test]
    fn knows_calls_properties_and_fallbacks() {
        assert_eq!(
            platform_member("String", "trim", true, false),
            Some("String")
        );
        assert_eq!(platform_member("String", "trim", false, false), None);
        assert_eq!(
            platform_member("Schema.DescribeSObjectResult", "fields", false, false),
            Some("Schema.SObjectTypeFields")
        );
        assert_eq!(
            platform_member("Thing__c", "getSObjectType", true, false),
            Some("Schema.SObjectType")
        );
        assert_eq!(
            platform_member("DmlException", "getMessage", true, false),
            Some("String")
        );
        assert_eq!(
            platform_member("a.DmlException", "getMessage", true, false),
            None
        );
        assert!(is_platform_class("System.Math"));
    }

    /// A standard object and a platform class of one name cannot be told
    /// apart where the name is used, so the host's list holds none of the latter.
    #[test]
    fn no_standard_object_is_a_platform_class() {
        let list = include_str!("../../../../packages/core/src/metadata/standard-objects.ts");
        let names: Vec<_> = list
            .lines()
            .filter_map(|line| line.trim().strip_prefix('"')?.strip_suffix("\","))
            .collect();
        assert!(names.contains(&"Account"));
        let both: Vec<_> = names
            .into_iter()
            .filter(|name| is_platform_class(name))
            .collect();
        assert_eq!(both, Vec::<&str>::new());
    }
}
