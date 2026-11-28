using System;

namespace Runlight;

/// <summary>Why an import of daily totals was refused, as a code the dashboard says in its own words.</summary>
public sealed class ImportRowsError : Exception
{
    public ImportRowsError()
        : this("", "")
    {
    }

    public ImportRowsError(string message)
        : this(message, "")
    {
    }

    public ImportRowsError(string message, Exception inner)
        : base(message, inner)
    {
        Code = "";
        Params = [];
    }

    public ImportRowsError(string message, string code, JsObject? parameters = null)
        : base(message)
    {
        Code = code;
        Params = parameters ?? [];
    }

    /// <summary>The code the dashboard says in its own words.</summary>
    public string Code { get; }

    /// <summary>The words that go into the message, each a string.</summary>
    public JsObject Params { get; }
}
