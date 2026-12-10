/** A doc comment before the class. */
@IsTest(SeeAllData=false)
public with sharing class EdgeCases extends Base implements Comparable {
    // Line comment with 'quotes' and /* no block */
    private static final Map<String, List<Id>> CACHE = new Map<String, List<Id>>();
    Long big = 9223372036854775807L; Decimal d = 1.5; Double e = 1.5e10; Integer dot = 1.; Object r = 1..2;
    String escaped = 'it\'s \\ fine'; String unterminated = 'runs to the line break
    ;
    String block = '''
        a text block with 'quotes' and /* no comment */
    ''';
    String names = 'é 中文 😀'; // non-ASCII inside a string
    Integer café = 1; Integer naïve = 2; // non-ASCII in identifiers
    Integer $dollar_and_underscore9 = a>=b ? c>>2 : d>>>e; Boolean x = a!=b && c<=d || !e;
    List<SObject> rows = [SELECT Id, Name FROM Account WHERE Name LIKE 'x%' LIMIT 10];
    /*/ odd */ /**/ /***/
    void m() { obj?.call(); a++; b -= 1; c ??= d; System.debug(`back`); # }
}
/* an unterminated comment at the end
