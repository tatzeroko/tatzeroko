/**
 * Every declaration the facts contract reads.
 */
@IsTest(SeeAllData=false)
global inherited sharing virtual class Declarations extends Base.Parent implements Comparable, Database.Batchable<SObject> {
    /** A constant. */
    public static final Integer LIMIT_ROWS = 10, OFFSET_ROWS = 2;
    private Map<String, List<Id>> byName = new Map<String, List<Id>>(), other;
    @TestVisible transient String[] names;
    // A line comment is not a doc.
    @AuraEnabled(cacheable=true)
    public String label { get; private set; }

    /* A plain block comment is a doc range too. */
    public Declarations() {}
    public Declarations(final Integer size, @SuppressWarnings('PMD') List<Map<Id, Account>> rows) { this(); }

    @AuraEnabled
    public static List<Account> find(String term) { return null; }
    abstract void later();
    webservice static String legacy() { return ''; }
    public override Integer compareTo(Object other) { return 0; }
    { initializer(); }
    static { staticInitializer(); }

    public enum Mood { HAPPY, SAD }
    private interface Shape { Decimal area(); }
    public class Inner1 { public class Inner2 { public class Inner3 { public class Inner4 { public class Inner5 {
        public class Inner6 { public class Inner7 { public class Inner8 { public class Inner9 { Integer tooDeep; } } } }
    } } } } }
    with sharing class Shared { Integer x; }
    Integer last;
}
